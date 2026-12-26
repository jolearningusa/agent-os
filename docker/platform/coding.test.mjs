// Tests for coding workspaces (docs/dsh_specs/dsh-coding-workspace.md, CW1
// and CW4): manifest fields, the coding bundles patch, GitHub App rows, and
// userd's choice of the dsh-dev image. No Docker: userd gets a fake Docker API.
//   node --test docker/platform/coding.test.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  CODING_PATCH_NAME, GITHUB_PATCH_NAME, renderGithubPatch, GH_COMMAND, GITHUB_ACCOUNT_KEY, GITHUB_APP_CLIENT_ID_PLACEHOLDER,
  GITHUB_APP_PACKAGE, commandExists, dumpCodingPatch, renderCodingPatch,
  resolveGithubClientId, writeCodingPatch,
} from './coding.mjs'
import { contractOfImage, inspectDshImage } from './image-contract.mjs'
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
  // CW4a: a person an admin has not allowed gets no GitHub App connection row.
  const denied = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => false, github: false })
  assert.equal(denied[0].insert.some((row) => row.id === 'github-app'), false)
  assert.equal(denied[0].insert.some((row) => row.id === 'forge-github'), true)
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
  const presentImages = new Set(['agent-os-dsh:test', 'agent-os-dsh-dev:test'])
  return {
    containers,
    presentImages,
    health: 'healthy',
    async inspectContainer(name) {
      const c = containers.get(name)
      return c ? { ...c, State: { ...c.State, Health: { Status: this.health } } } : undefined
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
    // Images the fake host already has; anything else is a 404 (not loaded, never pulled).
    // Labels are the DSH contract unless the test says otherwise (CI1).
    images: new Map(),
    async inspectImage(ref) {
      if (!presentImages.has(ref)) return undefined
      return this.images.get(ref) ?? dshImage(ref)
    },
  }
}

/** What `docker image inspect` returns for a DSH image of a contract version. */
const dshImage = (ref, contract = '1', { id, version = '0.3.0-rc.4' } = {}) => ({
  Id: id ?? `sha256:${ref}`,
  Config: {
    Labels: {
      ...(contract === undefined ? {} : { 'io.agent-os.dsh.contract-version': contract }),
      ...(version === undefined ? {} : { 'io.agent-os.dsh.version': version }),
    },
  },
})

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
  docker.presentImages.add('ghcr.io/me/dsh-coding:1')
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
  const { userd, docker } = fixture()
  docker.presentImages.add('my-dsh:1')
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

// ---- PR 164 review corrections (DR1–DR7) -----------------------------------

test('DR1: a custom image never gets the catalog admin token; our own images still do', async () => {
  const catalogDir = mkdtempSync(join(tmpdir(), 'coding-catalog-'))
  mkdirSync(join(catalogDir, 'skills'), { recursive: true })
  const token = 'test-catalog-token'
  const { userd, docker, settle } = fixture({ catalogDir, catalogToken: token })
  docker.presentImages.add('alice-dsh-coding:1') // the derived image is loaded and carries the contract labels
  const envOf = (id) => Object.fromEntries(userd.containerConfig(id).Env.map((e) => e.split(/=(.*)/s).slice(0, 2)))
  const bindsOf = (id) => userd.containerConfig(id).HostConfig.Binds

  const { id } = await userd.ensure('fay-coding@example.com')
  await settle()
  // Automatic slim image: the token file is bound, and removed by our entrypoint.
  assert.equal(envOf(id).DSH_CATALOG_TOKEN_FILE, '/run/agent-os/catalog-secret/token')
  const bind = bindsOf(id).find((b) => b.endsWith(':/run/agent-os/catalog-secret'))
  assert.ok(bind)
  assert.equal(readFileSync(join(bind.slice(0, bind.lastIndexOf(':')), 'token'), 'utf8'), token)

  // A custom image has its own entrypoint: no token bind, no token path.
  userd.setUserImage(id, 'alice-dsh-coding:1')
  assert.equal(bindsOf(id).some((b) => b.includes('catalog-secret')), false)
  assert.equal(envOf(id).DSH_CATALOG_TOKEN_FILE, undefined)
  // It still gets the read-only catalog mount.
  assert.ok(bindsOf(id).some((b) => b.endsWith(':/opt/agent-os/catalog:ro')))
  // The token file still exists on the host for the next own-image start; a
  // custom start never sees it because it is not in the binds.
  assert.equal(existsSync(join(bind.slice(0, bind.lastIndexOf(':')), 'token')), true)

  // Back to automatic (slim), and a coding workspace (dsh-dev): both are ours.
  userd.setUserImage(id)
  assert.equal(envOf(id).DSH_CATALOG_TOKEN_FILE, '/run/agent-os/catalog-secret/token')
  createWorkspace({
    home: join(userd.registry.dir, id, 'home'),
    workspaceRoot: join(userd.registry.dir, id, 'workspace'),
    title: 'Web app', kind: 'coding',
  })
  assert.equal(userd.containerConfig(id).Image, 'agent-os-dsh-dev:test')
  assert.equal(envOf(id).DSH_CATALOG_TOKEN_FILE, '/run/agent-os/catalog-secret/token')
  assert.ok(bindsOf(id).some((b) => b.includes('catalog-secret')))

  // A custom image again, started for real: the created container has no token.
  userd.setUserImage(id, 'alice-dsh-coding:1')
  await userd.stop(id)
  await userd.ensure('fay-coding@example.com')
  await settle()
  const c = docker.containers.get(`dsh-${id}`)
  assert.equal(c.Config.Image, 'alice-dsh-coding:1')
  assert.equal(c.HostConfig.Binds.some((b) => b.includes('catalog-secret')), false)
  assert.equal(c.Config.Env.some((e) => e.startsWith('DSH_CATALOG_TOKEN_FILE=')), false)
  assert.equal(c.Config.Env.some((e) => e.includes(token)), false)
})

test('DR3: an image that is not on the server is refused at save and the previous choice stays', async () => {
  const { userd, docker } = fixture()
  docker.presentImages.add('alice-dsh-coding:1')
  const id = userd.registry.create('gus-coding@example.com')
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const call = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))

  const ok = await call(`/users/${id}/image`, { image: 'alice-dsh-coding:1' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.chosen, 'alice-dsh-coding:1')

  // Not loaded on this host: 400 image_missing, nothing saved, never pulled
  // (the fake has no pull at all; inspectImage is the only lookup).
  const missing = await call(`/users/${id}/image`, { image: 'ghcr.io/you/agent-os-dsh-coding:1' })
  assert.equal(missing.status, 400)
  assert.deepEqual(missing.body, { error: 'image_missing' })
  assert.equal(userd.imageChoiceOf(id).chosen, 'alice-dsh-coding:1')

  // Junk is still a validation error, not image_missing.
  const junk = await call(`/users/${id}/image`, { image: 'bad image' })
  assert.equal(junk.status, 400)
  assert.equal(junk.body.error, 'bad_image_reference')

  // Clearing {} needs no image on the host.
  const cleared = await call(`/users/${id}/image`, {})
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.chosen, null)
})

test('DR10: a Docker inspect that times out answers 503 docker_unavailable, never a validation error', async () => {
  const { userd, docker, usersDir } = fixture()
  const logs = []
  const slow = createUserd({
    token: 't', usersDir, image: 'agent-os-dsh:test', imageDev: 'agent-os-dsh-dev:test', maxRunning: 2, idleMs: 60000,
    cpus: 1, memoryMb: 512, pids: 64, attach: [], modelProxyUrl: 'http://p', modelProxySecret: 's',
    publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '', ollamaModel: '', ollamaContext: '16384', catalogDir: '',
  }, { ...docker, presentImages: docker.presentImages, inspectImage: async () => { throw new Error('The operation was aborted due to timeout') } }, (line) => logs.push(line))
  const id = slow.registry.create('gus10-coding@example.com')
  docker.presentImages.add('alice-dsh-coding:1')
  slow.setUserImage(id, 'alice-dsh-coding:1')
  const port = await listen(slow.server)
  closers.push(() => slow.server.close())
  const call = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))

  // A valid name, but Docker cannot be asked: 503 with a stable code, the
  // previous choice stays, and the failure is logged for the operator.
  const timedOut = await call(`/users/${id}/image`, { image: 'ghcr.io/you/agent-os-dsh-coding:1' })
  assert.equal(timedOut.status, 503)
  assert.deepEqual(timedOut.body, { error: 'docker_unavailable' })
  assert.equal(slow.imageChoiceOf(id).chosen, 'alice-dsh-coding:1')
  assert.equal(logs.some((l) => /userd: image check for .* failed: .*timeout/.test(l)), true)
  // The Docker error text is never in the response.
  assert.equal(JSON.stringify(timedOut.body).includes('aborted'), false)

  // Junk is still judged before Docker is asked: bad_image_reference, not 503.
  const junk = await call(`/users/${id}/image`, { image: 'bad image' })
  assert.equal(junk.status, 400)
  assert.equal(junk.body.error, 'bad_image_reference')
})

test('DR4: a failed container is replaced once the person switches to another image', async () => {
  const { userd, docker, settle } = fixture()
  docker.presentImages.add('alice-dsh-coding:1')
  const { id } = await userd.ensure('hal-coding@example.com')
  await settle()
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'agent-os-dsh:test')

  // The chosen image starts but never becomes healthy.
  userd.setUserImage(id, 'alice-dsh-coding:1')
  await userd.stop(id)
  await userd.ensure('hal-coding@example.com')
  await settle()
  docker.health = 'unhealthy'
  assert.equal((await userd.ensure('hal-coding@example.com')).state, 'failed')
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'alice-dsh-coding:1')

  // Still the same (bad) image: stays failed, the container is left alone.
  assert.equal((await userd.ensure('hal-coding@example.com')).state, 'failed')

  // "Use automatic image" switches images: the next ensure replaces the
  // failed container instead of returning failed forever.
  userd.setUserImage(id)
  assert.equal((await userd.ensure('hal-coding@example.com')).state, 'starting')
  await settle()
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'agent-os-dsh:test')
})

test('DR4: a crashed container (another failed state) is replaced when the choice changes; its own slot is not capacity_full', async () => {
  const { userd, docker, settle } = fixture({ maxRunning: 1 })
  docker.presentImages.add('alice-dsh-coding:1')
  const { id } = await userd.ensure('bob4-coding@example.com')
  await settle()
  // Docker gave up restarting: running=false, non-zero exit code just now.
  docker.health = 'unhealthy'
  assert.equal((await userd.ensure('bob4-coding@example.com')).state, 'failed', 'unhealthy is failed')
  docker.health = 'healthy'
  // A crashed exit is failed too (ExitCode != 0, FinishedAt just now).
  const c = docker.containers.get(`dsh-${id}`)
  c.State = { Running: false, ExitCode: 1, FinishedAt: new Date().toISOString() }
  assert.equal((await userd.ensure('bob4-coding@example.com')).state, 'failed')
  // Same image: still failed, not restarted.
  assert.equal((await userd.ensure('bob4-coding@example.com')).state, 'failed')
  // New image chosen: replaced in place even though maxRunning is full.
  userd.setUserImage(id, 'alice-dsh-coding:1')
  const after = await userd.ensure('bob4-coding@example.com')
  assert.equal(after.state, 'starting')
  await settle()
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'alice-dsh-coding:1')
  assert.equal(docker.containers.get(`dsh-${id}`).State.Running, true)

  // A person whose container is running is never refused as capacity_full for their own start.
  const own = await userd.ensure('bob4-coding@example.com')
  assert.equal(own.state, 'starting', 'own running container counts as its slot, not as a foreign one')
  await settle()
  // Another person is still refused while that slot is taken.
  assert.equal((await userd.ensure('carol4-coding@example.com')).state, 'capacity_full')
})

test('DR6: a revoked device can be replaced by a new one for the same owner', async () => {
  const { userd } = fixture()
  const reg = userd.registerNode('ivy-coding@example.com', { id: 'n_aaaaaaaaaaaa', name: 'old-pc' })
  assert.equal(reg.node.id, 'n_aaaaaaaaaaaa')
  // A second device while the first is active is still refused.
  assert.equal(userd.registerNode('ivy-coding@example.com', { id: 'n_bbbbbbbbbbbb' }).error, 'node_exists')

  const revoked = userd.revokeNode('n_aaaaaaaaaaaa')
  assert.equal(revoked.node.id, 'n_aaaaaaaaaaaa')
  assert.equal((await userd.ensure('ivy-coding@example.com')).state, 'offline', 'a revoked node is offline')

  // A new device is accepted and replaces the revoked one.
  const fresh = userd.registerNode('ivy-coding@example.com', { id: 'n_cccccccccccc', name: 'new-pc', contract_version: 1 })
  assert.equal(fresh.error, undefined)
  assert.equal(fresh.node.id, 'n_cccccccccccc')
  assert.equal(userd.findNode('n_aaaaaaaaaaaa'), null, 'the revoked node is gone')
  userd.reportNode('n_cccccccccccc', { online: true })
  const ensured = await userd.ensure('ivy-coding@example.com')
  assert.equal(ensured.state, 'ready')
  assert.equal(ensured.host, 'n_cccccccccccc')
})

test('DR7: a damaged nodes.json keeps the running userd state; only a missing file means no nodes', async () => {
  const { userd, usersDir, docker, settle } = fixture()
  const reg = userd.registerNode('jo-coding@example.com', { id: 'n_dddddddddddd', name: 'jo-pc', contract_version: 1 })
  userd.reportNode('n_dddddddddddd', { online: true })
  assert.equal((await userd.ensure('jo-coding@example.com')).state, 'ready')

  // Damage the file while userd runs: it must not treat it as "no nodes" and
  // start a platform container for the device owner.
  const nodesFile = join(usersDir, 'nodes.json')
  writeFileSync(nodesFile, '{"nodes": {"n_dddddddddddd": {"id": "n_ddd')
  const ensured = await userd.ensure('jo-coding@example.com')
  assert.equal(ensured.state, 'ready', 'the last good node state is kept')
  assert.equal(ensured.host, 'n_dddddddddddd')
  assert.equal(docker.containers.size, 0, 'no platform container is created for the device owner')
  assert.equal(userd.findNode('n_dddddddddddd').id, reg.node.id)
  await settle()

  // A missing file is the first-run state: no nodes, no error.
  const fresh = fixture()
  assert.equal(fresh.userd.findNode('n_eeeeeeeeeeee'), null)
})

test('DR9: a damaged nodes.json at startup stops userd instead of running with no devices', () => {
  const { userd, usersDir, docker } = fixture()
  userd.registerNode('jo-coding@example.com', { id: 'n_dddddddddddd', name: 'jo-pc', contract_version: 1 })
  const nodesFile = join(usersDir, 'nodes.json')
  writeFileSync(nodesFile, '{"nodes": {"n_dddddddddddd": {"id": "n_ddd')

  // At startup there is no last good state: like a damaged registry.json,
  // userd refuses to start rather than silently dropping the device (DR9).
  assert.throws(() => createUserd({
    token: 't', usersDir, image: 'agent-os-dsh:test', imageDev: '', maxRunning: 2, idleMs: 60000,
    cpus: 1, memoryMb: 512, pids: 64, attach: [], modelProxyUrl: 'http://p', modelProxySecret: 's',
    publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '', ollamaModel: '', ollamaContext: '16384', catalogDir: '',
  }, docker, () => {}))
  // The file is left as it was: nothing rewrote it as empty.
  assert.equal(readFileSync(nodesFile, 'utf8'), '{"nodes": {"n_dddddddddddd": {"id": "n_ddd')
  // A file that parses but has no nodes object is refused the same way.
  writeFileSync(nodesFile, '[]')
  assert.throws(() => createUserd({
    token: 't', usersDir, image: 'agent-os-dsh:test', imageDev: '', maxRunning: 2, idleMs: 60000,
    cpus: 1, memoryMb: 512, pids: 64, attach: [], modelProxyUrl: 'http://p', modelProxySecret: 's',
    publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '', ollamaModel: '', ollamaContext: '16384', catalogDir: '',
  }, docker, () => {}))
})

test('CW4a: userd renders the stored App Client ID only for people the admin allowed; /github-app needs the bearer', async () => {
  const { userd, usersDir, settle } = fixture({ githubClientId: 'Iv23liHAND' })
  // An App created on /m/admin/github, device flow on, installed (secret.json is not needed to render).
  const dir = join(usersDir, 'github-app')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'app.json'), JSON.stringify({
    org: 'jolearningusa', app_id: 4242, slug: 'agent-os', client_id: 'Iv23liSTORED', device_flow: true,
    installations: [{ id: 77, account: 'jolearningusa', selection: 'selected', suspended: false, repos: ['jolearningusa/agent-os'] }],
    access: { mode: 'listed', emails: ['alice-gh@example.com'] },
  }))
  const patchFor = async (email) => {
    const { id } = await userd.ensure(email)
    await settle()
    const home = join(usersDir, id, 'home')
    createWorkspace({ home, workspaceRoot: join(usersDir, id, 'workspace'), title: 'Code', kind: 'coding' })
    await userd.stop(id)
    await userd.ensure(email)
    await settle()
    return readFileSync(join(home, CODING_PATCH_NAME), 'utf8')
  }
  const alice = await patchFor('alice-gh@example.com')
  assert.match(alice, /clientId: Iv23liSTORED/)
  const bob = await patchFor('bob-gh@example.com')
  assert.doesNotMatch(bob, /id: github-app/)
  assert.match(bob, /id: forge-github/)
  // The last layer carries the ID for Alice and turns the row off for Bob.
  const layer = (email) => readFileSync(join(usersDir, userd.registry.idFor(email), 'home', GITHUB_PATCH_NAME), 'utf8')
  assert.match(layer('alice-gh@example.com'), /clientId: Iv23liSTORED/)
  assert.match(layer('bob-gh@example.com'), /disabled: true/)
  assert.doesNotMatch(layer('bob-gh@example.com'), /Iv23li/)

  // A person with no coding workspace who installed the plugin from Discover
  // still gets the ID: the row then comes from the bundle's own patch, with
  // the placeholder, and this layer overrides it (the live bug, 2026-12-25).
  writeFileSync(join(dir, 'app.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, 'app.json'), 'utf8')), access: { mode: 'everyone', emails: [] } }))
  // The fixture allows two running people: make room.
  for (const email of ['alice-gh@example.com', 'bob-gh@example.com']) await userd.stop(userd.registry.idFor(email))
  const carol = await userd.ensure('carol-gh@example.com')
  await settle()
  const carolHome = join(usersDir, carol.id, 'home')
  assert.equal(existsSync(join(carolHome, CODING_PATCH_NAME)), false)
  assert.match(readFileSync(join(carolHome, GITHUB_PATCH_NAME), 'utf8'), /clientId: Iv23liSTORED/)

  // The HTTP surface: bearer required, status never carries a secret.
  await new Promise((r) => userd.server.listen(0, '127.0.0.1', r))
  const port = userd.server.address().port
  try {
    const anon = await fetch(`http://127.0.0.1:${port}/github-app`)
    assert.equal(anon.status, 401)
    const got = await fetch(`http://127.0.0.1:${port}/github-app`, { headers: { authorization: 'Bearer t' } })
    assert.equal(got.status, 200)
    const body = await got.json()
    assert.equal(body.ready, true)
    assert.equal(body.app.client_id, 'Iv23liSTORED')
    const bad = await fetch(`http://127.0.0.1:${port}/github-app/access`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ mode: 'nope' }) })
    assert.equal(bad.status, 400)
  } finally {
    userd.server.close()
  }
})

test('CW4a: the GitHub layer overrides the github-app row, never inserts it', () => {
  const on = renderGithubPatch({ clientId: 'Iv23liABC', allowed: true })
  assert.equal(on.length, 1)
  assert.equal(on[0].insert, undefined)
  assert.equal(on[0].id, 'github-app')
  assert.equal(on[0].name, GITHUB_APP_PACKAGE)
  assert.equal(on[0].config.connections[0].clientId, 'Iv23liABC')
  assert.equal(on[0].disabled, undefined, 'never turns on a row the person turned off')
  assert.deepEqual(renderGithubPatch({ allowed: false }), [{ id: 'github-app', name: GITHUB_APP_PACKAGE, disabled: true }])
  // No real ID (placeholder, empty, or something that looks like a secret): no layer.
  assert.deepEqual(renderGithubPatch({ clientId: '' }), [])
  assert.deepEqual(renderGithubPatch({ clientId: 'GITHUB_APP_CLIENT_ID' }), [])
  assert.deepEqual(renderGithubPatch({ clientId: 'ghp_secretsecret' }), [])
})

// ---- CI1: custom-image contract labels and floor -------------------------

test('CI1: the contract of an image is its labels; missing, malformed or old is refused', () => {
  const labels = (l) => ({ Config: { Labels: l } })
  const good = { 'io.agent-os.dsh.contract-version': '1', 'io.agent-os.dsh.version': '0.3.0-rc.4' }
  assert.deepEqual(contractOfImage(labels(good), 1), { contract: 1 })
  assert.deepEqual(contractOfImage(labels({ ...good, 'io.agent-os.dsh.contract-version': '2' }), 1), { contract: 2 })
  // Floor 0 disables the floor only: the labels must still be there and well formed.
  assert.deepEqual(contractOfImage(labels({ ...good, 'io.agent-os.dsh.contract-version': '0' }), 0), { contract: 0 })
  assert.equal(contractOfImage(labels({ ...good, 'io.agent-os.dsh.contract-version': '0' }), 1).error, 'image_needs_upgrade')
  // Malformed contract: not an integer. A missing version label: not our base either.
  for (const bad of ['', '01', '-1', '1.0', '1 ', ' 1', 'v1', '1e3', '2147483648', '99999999999999999999']) {
    assert.equal(contractOfImage(labels({ ...good, 'io.agent-os.dsh.contract-version': bad }), 0).error, 'image_not_dsh', bad)
  }
  assert.equal(contractOfImage(labels({ ...good, 'io.agent-os.dsh.version': '  ' }), 0).error, 'image_not_dsh')
  assert.equal(contractOfImage(labels({ 'io.agent-os.dsh.contract-version': '1' }), 0).error, 'image_not_dsh')
  assert.equal(contractOfImage(labels({}), 0).error, 'image_not_dsh')
  assert.equal(contractOfImage({ Config: {} }, 0).error, 'image_not_dsh')
  assert.equal(contractOfImage(undefined, 0).error, 'image_missing')
})

test('CI1 save: an image on the host without valid labels or below the floor is refused; the choice stays', async () => {
  const { userd, docker } = fixture()
  docker.presentImages.add('custom:old')
  docker.images.set('custom:old', dshImage('custom:old', '0'))
  docker.presentImages.add('custom:plain')
  docker.images.set('custom:plain', { Id: 'sha256:plain', Config: { Labels: { 'org.opencontainers.image.title': 'ubuntu' } } })
  docker.presentImages.add('custom:v1')
  docker.presentImages.add('custom:v2')
  docker.images.set('custom:v2', dshImage('custom:v2', '2'))
  const id = userd.registry.create('hal11-coding@example.com')
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const call = (image) => fetch(`http://127.0.0.1:${port}/users/${id}/image`, {
    method: 'POST', body: JSON.stringify({ image }), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))

  assert.deepEqual(await call('custom:v1'), { status: 200, body: { image: 'custom:v1', chosen: 'custom:v1', default: 'agent-os-dsh:test', coding: 'agent-os-dsh-dev:test' } })
  assert.deepEqual(await call('custom:old'), { status: 400, body: { error: 'image_needs_upgrade' } })
  assert.deepEqual(await call('custom:plain'), { status: 400, body: { error: 'image_not_dsh' } })
  assert.deepEqual(await call('custom:not-loaded'), { status: 400, body: { error: 'image_missing' } })
  assert.equal(userd.imageChoiceOf(id).chosen, 'custom:v1', 'a refused save never replaces a working choice')
  assert.deepEqual(await call('custom:v2'), { status: 200, body: { image: 'custom:v2', chosen: 'custom:v2', default: 'agent-os-dsh:test', coding: 'agent-os-dsh-dev:test' } })
})

test('CI1 start: a saved image deleted, relabelled or below the floor since it was saved fails /ensure with its code', async () => {
  const { userd, docker, settle } = fixture()
  docker.presentImages.add('custom:dev')
  const id = userd.registry.create('iris11-coding@example.com')
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const ensure = () => fetch(`http://127.0.0.1:${port}/ensure`, {
    method: 'POST', body: JSON.stringify({ email: 'iris11-coding@example.com' }), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))
  const save = (image) => fetch(`http://127.0.0.1:${port}/users/${id}/image`, {
    method: 'POST', body: JSON.stringify({ image }), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))

  // Saved while valid; then the operator deleted, replaced or downgraded the image.
  for (const [change, code] of [
    [() => docker.presentImages.delete('custom:dev'), 'image_missing'],
    [() => docker.images.set('custom:dev', { Id: 'sha256:other', Config: { Labels: {} } }), 'image_not_dsh'],
    [() => docker.images.set('custom:dev', dshImage('custom:dev', '0', { id: 'sha256:sha256:custom:dev' })), 'image_needs_upgrade'],
  ]) {
    docker.presentImages.add('custom:dev')
    docker.images.delete('custom:dev')
    assert.equal((await save('custom:dev')).status, 200)
    docker.incarnations = (docker.incarnations ?? 0) + 1
    change()
    const got = await ensure()
    assert.deepEqual(got, { status: 400, body: { id, state: 'failed', error: code } }, code)
    assert.equal(docker.containers.has(`dsh-${id}`), false, `${code}: no container is created or removed`)
    assert.equal(userd.imageChoiceOf(id).image, 'custom:dev', 'no silent fallback to another image')
    assert.equal(userd.imageChoiceOf(id).chosen, 'custom:dev', 'the saved choice is kept in case the operator loads the image again')
  }

  // An image replaced by a new build of the same tag is still accepted; the next start uses it.
  docker.presentImages.add('custom:dev')
  docker.images.set('custom:dev', dshImage('custom:dev', '1', { id: 'sha256:rebuilt' }))
  const ok = await ensure()
  assert.deepEqual(ok, { status: 200, body: { id, state: 'starting' } })
  await settle()
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'custom:dev')
})

test('CI1 start: Docker unavailable or slow is a failed start, never a report that the image is invalid', async () => {
  const { docker, usersDir } = fixture()
  docker.presentImages.add('custom:slow')
  const logs = []
  let inspectImage = docker.inspectImage
  const userd = createUserd({
    token: 't', usersDir, image: 'agent-os-dsh:test', imageDev: 'agent-os-dsh-dev:test', maxRunning: 2, idleMs: 60000,
    cpus: 1, memoryMb: 512, pids: 64, attach: [], modelProxyUrl: 'http://p', modelProxySecret: 's',
    publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '', ollamaModel: '', ollamaContext: '16384', catalogDir: '',
  }, { ...docker, inspectImage: (ref) => inspectImage(ref) }, (line) => logs.push(line))
  const id = userd.registry.create('jude11-coding@example.com')
  userd.setUserImage(id, 'custom:slow')
  inspectImage = async () => { throw new Error('docker GET /images/custom:slow/json timed out') }
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const ensure = () => fetch(`http://127.0.0.1:${port}/ensure`, {
    method: 'POST', body: JSON.stringify({ email: 'jude11-coding@example.com' }), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))
  const got = await ensure()
  assert.deepEqual(got, { status: 400, body: { id, state: 'failed', error: 'docker_unavailable' } })
  assert.equal(JSON.stringify(got.body).includes('timed out'), false, 'Docker text never reaches the caller')
  assert.equal(logs.some((l) => l.includes('image check for') && l.includes('timed out')), true, 'the operator log keeps the reason')
  assert.equal(docker.containers.has(`dsh-${id}`), false)
})

test('CI1: dsh-dev and the slim default are checked or skipped as the spec says', async () => {
  // Slim: the check is skipped (a host from before the contract labels still starts slim people).
  const slim = fixture()
  const ref = await slim.userd.ensure('kim11-coding@example.com')
  await slim.settle()
  assert.equal(slim.docker.containers.get(`dsh-${ref.id}`).Config.Image, 'agent-os-dsh:test')

  // dsh-dev without contract labels (a platform build bug): refused, the same path as a custom image.
  const dev = fixture()
  dev.docker.images.set('agent-os-dsh-dev:test', { Id: 'sha256:dev-unlabeled', Config: { Labels: {} } })
  const first = await dev.userd.ensure('lou11-coding@example.com')
  await dev.settle()
  await dev.userd.stop(first.id)
  createWorkspace({ home: join(dev.usersDir, first.id, 'home'), workspaceRoot: join(dev.usersDir, first.id, 'workspace'), title: 'Code', kind: 'coding' })
  dev.docker.presentImages.delete('agent-os-dsh-dev:test')
  const missing = await dev.userd.ensure('lou11-coding@example.com')
  assert.deepEqual(missing, { id: first.id, state: 'failed', error: 'image_missing' })
  dev.docker.presentImages.add('agent-os-dsh-dev:test')
  const bad = await dev.userd.ensure('lou11-coding@example.com')
  assert.deepEqual(bad, { id: first.id, state: 'failed', error: 'image_not_dsh' })
  // A dsh-dev below the floor is refused, and with a floor of 0 it starts.
  dev.docker.images.set('agent-os-dsh-dev:test', dshImage('agent-os-dsh-dev:test', '0'))
  assert.deepEqual(await dev.userd.ensure('lou11-coding@example.com'), { id: first.id, state: 'failed', error: 'image_needs_upgrade' })
  const noFloor = fixture({ byocMinContractVersion: 0 })
  noFloor.docker.images.set('agent-os-dsh-dev:test', dshImage('agent-os-dsh-dev:test', '0'))
  const bob = await noFloor.userd.ensure('max11-coding@example.com')
  await noFloor.settle()
  await noFloor.userd.stop(bob.id)
  createWorkspace({ home: join(noFloor.usersDir, bob.id, 'home'), workspaceRoot: join(noFloor.usersDir, bob.id, 'workspace'), title: 'Code', kind: 'coding' })
  assert.equal((await noFloor.userd.ensure('max11-coding@example.com')).state, 'starting')
  await noFloor.settle()
  assert.equal(noFloor.docker.containers.get(`dsh-${bob.id}`).Config.Image, 'agent-os-dsh-dev:test')
})

test('CI1: inspectDshImage never throws and never pulls', async () => {
  const calls = []
  const docker = {
    inspectImage: async (ref) => { calls.push(['inspect', ref]); return ref === 'gone:1' ? undefined : dshImage(ref) },
  }
  assert.deepEqual(await inspectDshImage(docker, 'gone:1', 1), { error: 'image_missing', contract: null, id: null })
  assert.equal(contractOfImage({ Id: 'x', Config: { Labels: { 'io.agent-os.dsh.contract-version': '01', 'io.agent-os.dsh.version': 'v' } } }, 0).error, 'image_not_dsh')
  assert.deepEqual(await inspectDshImage(docker, 'here:1', 1), { contract: 1, id: 'sha256:here:1' })
  assert.deepEqual((await inspectDshImage({ inspectImage: async () => { throw new Error('boom') } }, 'x:1', 1)).error, 'docker_unavailable')
  assert.deepEqual(calls, [['inspect', 'gone:1'], ['inspect', 'here:1']])
})

/**
 * A fake Docker API whose calls yield between steps, the way the real one
 * does over the socket, so that concurrent userd calls can interleave.
 */
function tickingDocker() {
  const containers = new Map()
  const networks = new Map()
  const tick = () => new Promise((r) => setImmediate(r))
  const copies = []
  return {
    containers,
    copies,
    health: 'healthy',
    async inspectContainer(name) {
      await tick()
      const c = containers.get(name)
      return c ? { ...c, State: { ...c.State, Health: { Status: this.health } } } : undefined
    },
    async listContainers(labels) {
      await tick()
      const [k, v] = labels[0].split('=')
      return [...containers.values()].filter((c) => c.Config.Labels[k] === v)
        .map((c) => ({ Labels: c.Config.Labels, State: c.State.Running ? 'running' : 'exited' }))
    },
    async createContainer(name, config) {
      await tick()
      copies.push(name)
      containers.set(name, { Name: name, Config: { ...config }, HostConfig: config.HostConfig, State: { Running: false } })
    },
    async startContainer(name) {
      await tick()
      containers.get(name).State = { Running: true, StartedAt: new Date().toISOString() }
    },
    async stopContainer(name) { containers.get(name).State.Running = false },
    async removeContainer(name) { await tick(); containers.delete(name) },
    async inspectNetwork(name) { await tick(); return networks.get(name) },
    async createNetwork(name) { await tick(); networks.set(name, { Name: name, Containers: {} }) },
    async removeNetwork(name) { networks.delete(name) },
    async connectNetwork(net, container) { networks.get(net).Containers[container] = { Name: container } },
    async disconnectNetwork(net, container) { delete networks.get(net)?.Containers[container] },
    async inspectImage(ref) {
      await tick()
      return dshImage(ref)
    },
  }
}

function tickingFixture(overrides = {}) {
  const usersDir = mkdtempSync(join(tmpdir(), 'coding-userd-'))
  const docker = tickingDocker()
  const logs = []
  const userd = createUserd({
    token: 't', usersDir, image: 'agent-os-dsh:test', imageDev: 'agent-os-dsh-dev:test',
    maxRunning: 2, idleMs: 60000, cpus: 1, memoryMb: 512, pids: 64, attach: [],
    modelProxyUrl: 'http://p', modelProxySecret: 's', publicUrl: '', trustedHosts: '', allowedEmails: [],
    usageFile: '', ollamaModel: '', ollamaContext: '16384', catalogDir: '', ...overrides,
  }, docker, (line) => logs.push(line))
  return { userd, docker, usersDir, logs }
}

test('concurrent /ensure calls for a stopped person start one container, not one per request', async () => {
  // The browser sends several requests at once when Agent Cloud is stopped
  // (the page and its API calls). Each one that gets past the in-flight check
  // runs start(), which removes the container another start just created.
  const { userd, docker, usersDir } = tickingFixture()
  // A coding workspace: this person also starts from the checked dsh-dev image.
  const first = await userd.ensure('nina-coding@example.com')
  await new Promise((r) => setTimeout(r, 20))
  const { id } = first
  await userd.stop(id)
  createWorkspace({ home: join(usersDir, id, 'home'), workspaceRoot: join(usersDir, id, 'workspace'), title: 'Code', kind: 'coding' })
  docker.copies.length = 0

  const got = await Promise.all([
    userd.ensure('nina-coding@example.com'),
    userd.ensure('nina-coding@example.com'),
    userd.ensure('nina-coding@example.com'),
    userd.ensure('nina-coding@example.com'),
  ])
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(got.map((r) => r.state), ['starting', 'starting', 'starting', 'starting'])
  assert.deepEqual(docker.copies, [`dsh-${id}`], 'one container is created for one start')
  assert.equal(docker.containers.has(`dsh-${id}`), true, 'the container that was created is still there')
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'agent-os-dsh-dev:test')
  assert.equal(docker.containers.get(`dsh-${id}`).State.Running, true)
})

test('concurrent /ensure calls for a stopped person on a custom image start one container', async () => {
  const { userd, docker } = tickingFixture()
  const id = userd.registry.create('omar-coding@example.com')
  userd.setUserImage(id, 'custom:v1')
  const results = await Promise.all([
    userd.ensure('omar-coding@example.com'),
    userd.ensure('omar-coding@example.com'),
    userd.ensure('omar-coding@example.com'),
  ])
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(results.map((r) => r.state), ['starting', 'starting', 'starting'])
  assert.deepEqual(docker.copies, [`dsh-${id}`], 'one container is created for one start')
  assert.equal(docker.containers.size, 1, 'and it survives')
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'custom:v1')
})
