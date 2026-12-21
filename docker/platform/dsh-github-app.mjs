// Load @jolearningusa/dsh-github-app into the DSH web profile for a coding
// workspace. Spec: docs/dsh_specs/dsh-coding-workspace.md (CW4).
//
// The plugin is a harness bundle in the mounted catalog checkout. A person
// with only general workspaces does not get the bundle (AC-6). Tokens stay
// in DSH's credential store; this prepare step never reads a secret.

import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODING_PATCH_NAME } from './coding.mjs'
import { WEB_PROFILE_BUNDLES } from './dsh-catalog.mjs'

export const PLUGIN_NAME = '@jolearningusa/dsh-github-app'
export const DEFAULT_PLUGIN_DIR = '/opt/agent-os/catalog/repo/catalog/harness-plugins/github-app'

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

function readPluginPackage(pluginDir) {
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  if (manifest.name !== PLUGIN_NAME) {
    throw new Error(`dsh-github-app: ${pluginDir} is not ${PLUGIN_NAME}`)
  }
  return manifest
}

function codingPatchPresent(home) {
  const file = join(home, CODING_PATCH_NAME)
  if (!existsSync(file)) return false
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}

function profileDir(home, profile) {
  return join(home, 'profiles', profile)
}

function readManifest(dir, profile) {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    const bundles = profile === 'web' ? [...WEB_PROFILE_BUNDLES] : ['@deepseek-ai/dsh-base']
    return {
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles } },
    }
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

function writeManifest(dir, manifest) {
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function ensureProfileFiles(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const userPatch = join(dir, 'cordis.patch.yml')
  if (!existsSync(userPatch)) writeFileSync(userPatch, PROFILE_PATCH_TEMPLATE)
  const workspace = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspace)) writeFileSync(workspace, PROFILE_PNPM_WORKSPACE)
}

function linkPlugin(dir, absPlugin) {
  const linkParent = join(dir, 'node_modules', '@jolearningusa')
  mkdirSync(linkParent, { recursive: true })
  const link = join(linkParent, 'dsh-github-app')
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
    throw new Error('dsh-github-app: profile node_modules entry is not a symlink')
  } else {
    symlinkSync(absPlugin, link)
  }
}

function unlinkPlugin(dir) {
  const link = join(dir, 'node_modules', '@jolearningusa', 'dsh-github-app')
  let existing
  try {
    existing = lstatSync(link)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return
  }
  if (existing.isSymbolicLink()) unlinkSync(link)
}

/** Point the profile at the GitHub App bundle. */
export function ensureProfile({ home, profile = 'web', pluginDir }) {
  const absPlugin = resolve(pluginDir)
  const pkg = readPluginPackage(absPlugin)
  const dir = profileDir(home, profile)
  ensureProfileFiles(dir)
  const manifest = readManifest(dir, profile)
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw new Error('dsh-github-app: profile bundles missing')
  if (!bundles.includes(PLUGIN_NAME)) bundles.push(PLUGIN_NAME)
  writeManifest(dir, manifest)
  linkPlugin(dir, absPlugin)
  return { dir, version: pkg.version }
}

/** Drop the GitHub App bundle so a general-only person does not load it. */
export function removeProfile({ home, profile = 'web' }) {
  const dir = profileDir(home, profile)
  const manifestPath = join(dir, 'package.json')
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles
    if (Array.isArray(bundles) && bundles.includes(PLUGIN_NAME)) {
      manifest.dsh.profile.bundles = bundles.filter((name) => name !== PLUGIN_NAME)
      writeManifest(dir, manifest)
    }
  }
  if (existsSync(dir)) unlinkPlugin(dir)
  return { dir }
}

export function prepare(env) {
  if (!env.DSH_HOME) throw new Error('dsh-github-app: DSH_HOME is required')
  const profile = env.DSH_PROFILE || 'web'
  if (!codingPatchPresent(env.DSH_HOME)) {
    removeProfile({ home: env.DSH_HOME, profile })
    return { loaded: false }
  }
  const pluginDir = env.DSH_GITHUB_APP_PLUGIN_DIR || DEFAULT_PLUGIN_DIR
  if (!existsSync(join(pluginDir, 'package.json'))) {
    throw new Error('dsh-github-app: plugin missing from the catalog checkout')
  }
  const loaded = ensureProfile({ home: env.DSH_HOME, profile, pluginDir })
  return { loaded: true, profile: loaded }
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
  if (command === 'prepare') {
    try {
      const result = prepare(process.env)
      if (result.loaded) process.stderr.write('dsh-github-app: loaded\n')
    } catch (err) {
      process.stderr.write(`dsh-github-app: ${err.message}\n`)
      process.exit(1)
    }
  } else {
    process.stderr.write('dsh-github-app: unknown command\n')
    process.exit(1)
  }
}
