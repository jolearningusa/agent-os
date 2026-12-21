// Load @jolearningusa/dsh-github-app for a coding workspace.
//   node --test docker/platform/dsh-github-app.test.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CODING_PATCH_NAME } from './coding.mjs'
import { WEB_PROFILE_BUNDLES } from './dsh-catalog.mjs'
import {
  DEFAULT_PLUGIN_DIR, PLUGIN_NAME, ensureProfile, prepare, removeProfile,
} from './dsh-github-app.mjs'

const PLUGIN_DIR = fileURLToPath(new URL('../../llm-agents/catalog/harness-plugins/github-app/', import.meta.url))
const pluginCheckedOut = existsSync(join(PLUGIN_DIR, 'package.json'))
const closers = []
after(() => Promise.all(closers.splice(0).map((close) => close())))

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'dsh-github-app-'))
}

function fixturePlugin() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-github-plugin-'))
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: PLUGIN_NAME,
    version: '0.1.0',
  })}\n`)
  return dir
}

test('default plugin dir is the catalog checkout path', () => {
  assert.equal(DEFAULT_PLUGIN_DIR, '/opt/agent-os/catalog/repo/catalog/harness-plugins/github-app')
})

test('a coding profile gains the github-app bundle and symlink', () => {
  const home = tempHome()
  const pluginDir = fixturePlugin()
  const first = ensureProfile({ home, pluginDir })
  assert.equal(first.version, '0.1.0')
  const manifest = JSON.parse(readFileSync(join(first.dir, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, [...WEB_PROFILE_BUNDLES, PLUGIN_NAME])
  assert.equal(readlinkSync(join(first.dir, 'node_modules', '@jolearningusa', 'dsh-github-app')), resolve(pluginDir))
  ensureProfile({ home, pluginDir })
  const again = JSON.parse(readFileSync(join(first.dir, 'package.json'), 'utf8'))
  assert.deepEqual(again.dsh.profile.bundles, manifest.dsh.profile.bundles)
})

test('prepare loads the plugin only when the coding patch is present', () => {
  const home = tempHome()
  const pluginDir = fixturePlugin()
  const skipped = prepare({ DSH_HOME: home, DSH_GITHUB_APP_PLUGIN_DIR: pluginDir })
  assert.equal(skipped.loaded, false)
  assert.equal(existsSync(join(home, 'profiles', 'web', 'node_modules', '@jolearningusa', 'dsh-github-app')), false)

  writeFileSync(join(home, CODING_PATCH_NAME), '- insert: []\n')
  const loaded = prepare({ DSH_HOME: home, DSH_GITHUB_APP_PLUGIN_DIR: pluginDir })
  assert.equal(loaded.loaded, true)
  const manifest = JSON.parse(readFileSync(join(home, 'profiles', 'web', 'package.json'), 'utf8'))
  assert.equal(manifest.dsh.profile.bundles.includes(PLUGIN_NAME), true)

  writeFileSync(join(home, CODING_PATCH_NAME), '')
  const removed = prepare({ DSH_HOME: home, DSH_GITHUB_APP_PLUGIN_DIR: pluginDir })
  assert.equal(removed.loaded, false)
  const after = JSON.parse(readFileSync(join(home, 'profiles', 'web', 'package.json'), 'utf8'))
  assert.equal(after.dsh.profile.bundles.includes(PLUGIN_NAME), false)
})

test('prepare fails closed when the catalog plugin is missing', () => {
  const home = tempHome()
  writeFileSync(join(home, CODING_PATCH_NAME), '- insert: []\n')
  assert.throws(
    () => prepare({ DSH_HOME: home, DSH_GITHUB_APP_PLUGIN_DIR: join(home, 'missing-plugin') }),
    /plugin missing/,
  )
})

test('removeProfile leaves other bundles in place', () => {
  const home = tempHome()
  const pluginDir = fixturePlugin()
  ensureProfile({ home, pluginDir })
  const dir = join(home, 'profiles', 'web')
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  manifest.dsh.profile.bundles.push('@jolearningusa/dsh-catalog')
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  removeProfile({ home })
  const after = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(after.dsh.profile.bundles.includes(PLUGIN_NAME), false)
  assert.equal(after.dsh.profile.bundles.includes('@jolearningusa/dsh-catalog'), true)
})

test('the checked-out plugin package is the GitHub App connector', {
  skip: pluginCheckedOut ? false : 'llm-agents is not checked out',
}, () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(manifest.name, PLUGIN_NAME)
  const patch = readFileSync(join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: github-app/)
  assert.match(patch, /mode: user/)
  assert.match(patch, /clientId: GITHUB_APP_CLIENT_ID/)
  const account = readFileSync(join(PLUGIN_DIR, 'src', 'account.ts'), 'utf8')
  assert.match(account, /GitHub App: \$\{titleCase\(connection\.id\)\}/)
  assert.match(account, /Not connected/)
  assert.match(account, /Connected as \$\{account\.actor\}/)
  assert.match(account, /Disconnect/)
})

test('prepare requires DSH_HOME', () => {
  assert.throws(() => prepare({}), /DSH_HOME is required/)
})

test('ensureProfile rejects a directory that is not the plugin', () => {
  const home = tempHome()
  const dir = mkdtempSync(join(tmpdir(), 'not-plugin-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"name":"other"}\n')
  assert.throws(() => ensureProfile({ home, pluginDir: dir }), /is not @jolearningusa\/dsh-github-app/)
})
