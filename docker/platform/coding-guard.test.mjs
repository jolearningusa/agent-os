// CW3: guard permission table and decisions (docs/dsh_specs/dsh-coding-workspace.md).
//   node --test docker/platform/coding-guard.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dumpCodingPatch, renderCodingPatch } from './coding.mjs'
import {
  GUARD_PERMISSIONS, GUARD_PLUGIN_NAME, GUARD_ROW_ID, TOOL_PERMISSIONS,
  WEBFETCH_ALLOW_HOSTS, guardDecision, guardRow, permissionFor, workspaceRelative,
} from './coding-guard.mjs'
import { createWorkspace, seedHomeWorkspace } from './workspaces.mjs'

const ROOT = '/workspace/web-app'
const call = (overrides = {}) => guardDecision({ workspaceRoot: ROOT, ...overrides })

function fresh() {
  const home = mkdtempSync(join(tmpdir(), 'cw3-guard-home-'))
  const root = mkdtempSync(join(tmpdir(), 'cw3-guard-root-'))
  seedHomeWorkspace(home, root)
  return { home, root }
}

test('CW3: the tool -> permission mapping follows the OpenCode vocabulary', () => {
  assert.equal(TOOL_PERMISSIONS.bash, 'shell')
  assert.equal(TOOL_PERMISSIONS.write, 'edit')
  assert.equal(TOOL_PERMISSIONS.lsp, 'read')
  assert.equal(TOOL_PERMISSIONS.web_fetch, 'webfetch')
  assert.equal(permissionFor('terminal_run', {}), 'opaque')
  assert.equal(permissionFor('subagent_spawn', {}), 'subagent')
  assert.equal(permissionFor('mcp__github__list', {}), 'mcp.use')
  assert.equal(permissionFor('something_new', {}), 'opaque', 'an unreadable call is blocked, not allowed')
  assert.equal(permissionFor('read', { path: '/etc/passwd', workspaceRoot: ROOT }), 'external_directory')
  assert.equal(workspaceRelative('src/main.ts', ROOT), 'src/main.ts')
  assert.equal(workspaceRelative(`${ROOT}/src/main.ts`, ROOT), 'src/main.ts')
  assert.equal(workspaceRelative(`${ROOT}/../other`, ROOT), '../other')
  assert.equal(workspaceRelative('/workspace/other/x', ROOT), null)
  assert.deepEqual(GUARD_PERMISSIONS.specialists.planner.editOnly, ['.agent-os/plans/'])
  assert.equal(GUARD_PERMISSIONS.external_directory.default, 'deny')
})

test('CW3 (AC-4): planner writes only into .agent-os/plans/; reviewer is read-only', () => {
  const inPlans = call({ specialist: 'planner', tool: 'edit', path: `${ROOT}/.agent-os/plans/plan.md` })
  assert.equal(inPlans.decision, 'allow')
  const outside = call({ specialist: 'planner', tool: 'edit', path: `${ROOT}/src/index.ts` })
  assert.equal(outside.decision, 'deny')
  assert.match(outside.reason, /\.agent-os\/plans\//)
  assert.equal(call({ specialist: 'planner', tool: 'bash', command: 'ls' }).decision, 'deny')
  assert.equal(call({ specialist: 'planner', tool: 'read', path: `${ROOT}/README.md` }).decision, 'allow')
  const reviewEdit = call({ specialist: 'reviewer', tool: 'edit', path: `${ROOT}/src/index.ts` })
  assert.equal(reviewEdit.decision, 'deny')
  assert.match(reviewEdit.reason, /read-only/)
  assert.equal(call({ specialist: 'reviewer', tool: 'bash', command: 'git diff HEAD~1' }).decision, 'allow')
  assert.equal(call({ specialist: 'reviewer', tool: 'bash', command: 'make test' }).decision, 'deny')
  assert.equal(call({ specialist: 'coder', tool: 'edit', path: `${ROOT}/src/index.ts` }).decision, 'allow')
})

test('CW3: shell denials, external directories, opaque code and webfetch allow-list', () => {
  assert.equal(call({ tool: 'bash', command: 'git status' }).decision, 'allow')
  const force = call({ tool: 'bash', command: 'git push --force origin main' })
  assert.equal(force.decision, 'deny')
  assert.match(force.reason, /force/)
  assert.equal(call({ tool: 'bash', command: 'git push --force-with-lease' }).decision, 'allow')
  assert.equal(call({ tool: 'bash', command: 'rm -rf /' }).decision, 'deny')
  const outsideWrite = call({ tool: 'bash', command: 'echo x > /etc/passwd' })
  assert.equal(outsideWrite.decision, 'deny')
  assert.match(outsideWrite.reason, /outside/)
  assert.equal(call({ tool: 'bash', command: `echo x > ${ROOT}/note.txt` }).decision, 'allow')
  const outside = call({ tool: 'read', path: '/workspace/other/secret.md' })
  assert.equal(outside.decision, 'deny')
  assert.equal(outside.permission, 'external_directory')
  const opaque = call({ tool: 'run_code', command: 'print(1)' })
  assert.equal(opaque.decision, 'deny')
  assert.match(opaque.reason, /sandboxd/)
  assert.equal(call({ tool: 'run_code', sandbox: true }).decision, 'allow')
  assert.equal(call({ specialist: 'planner', tool: 'workflow', sandbox: true }).decision, 'deny')
  assert.equal(call({ tool: 'web_fetch', command: `https://${WEBFETCH_ALLOW_HOSTS[0]}/lodash` }).decision, 'allow')
  assert.equal(call({ tool: 'web_fetch', command: 'https://evil.example/x' }).decision, 'deny')
  assert.equal(call({ tool: 'web_fetch', command: 'no url here' }).decision, 'deny')
  assert.equal(call({ tool: 'subagent', specialist: 'planner' }).decision, 'deny')
  assert.equal(call({ tool: 'subagent', specialist: 'coder' }).decision, 'allow')
})

test('CW3: guardRow is plain YAML and only rendered when the catalog ships the plugin', () => {
  const row = guardRow()
  assert.equal(row.id, GUARD_ROW_ID)
  assert.equal(row.name, GUARD_PLUGIN_NAME)
  assert.deepEqual(row.config.permissions.specialists.planner.editOnly, ['.agent-os/plans/'])
  const { home, root } = fresh()
  // AC-6: no coding workspace, no patch at all.
  assert.deepEqual(renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true, guardPlugin: GUARD_PLUGIN_NAME }), [])
  createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding' })
  const plain = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  assert.equal(plain[0].insert.some((r) => r.id === GUARD_ROW_ID), false, 'no missing package by default')
  const withGuard = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true, guardPlugin: GUARD_PLUGIN_NAME })
  const guard = withGuard[0].insert.find((r) => r.id === GUARD_ROW_ID)
  assert.equal(guard.name, GUARD_PLUGIN_NAME)
  assert.deepEqual(guard.config.permissions.webfetch.allowHosts, WEBFETCH_ALLOW_HOSTS)
  const text = dumpCodingPatch(withGuard)
  assert.match(text, /id: agent-os-guard/)
  assert.match(text, /editOnly:/)
  assert.match(text, /\.agent-os\/plans\//)
  assert.doesNotMatch(text, /!!/)
  // A custom bundle name is honoured (the catalog owns the package name).
  const custom = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true, guardPlugin: '@acme/guard' })
  assert.equal(custom[0].insert.find((r) => r.id === GUARD_ROW_ID).name, '@acme/guard')
})
