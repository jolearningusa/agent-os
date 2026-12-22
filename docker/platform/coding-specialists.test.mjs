// CW3: coding specialists as catalog starters (docs/dsh_specs/dsh-coding-workspace.md).
//   node --test docker/platform/coding-specialists.test.mjs
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CODING_DEFAULT_SPECIALIST, CODING_SPECIALIST_MODES, CODING_SPECIALIST_NAMES,
  codingSpecialistItems, codingSpecialists,
} from './coding-presets.mjs'
import { listSpecialists, readSpecialistFile, renderSpecialistsPatch } from './specialists.mjs'
import {
  createWorkspace, readManifest, seedHomeWorkspace, updateWorkspace,
} from './workspaces.mjs'

const CATALOG_SPECIALISTS = fileURLToPath(new URL('../catalog/specialists/', import.meta.url))

function fresh() {
  const home = mkdtempSync(join(tmpdir(), 'cw3-home-'))
  const root = mkdtempSync(join(tmpdir(), 'cw3-root-'))
  const catalogDir = mkdtempSync(join(tmpdir(), 'cw3-catalog-'))
  seedHomeWorkspace(home, root)
  // What scripts/platform/fetch-catalog.sh copies onto the server.
  mkdirSync(join(catalogDir, 'specialists'))
  for (const name of CODING_SPECIALIST_NAMES) {
    cpSync(join(CATALOG_SPECIALISTS, `specialist.${name}.yaml`), join(catalogDir, 'specialists', `specialist.${name}.yaml`))
  }
  return { home, root, catalogDir }
}

test('CW3: the three presets are valid read-only catalog specialist files', () => {
  assert.deepEqual(CODING_SPECIALIST_NAMES, ['coder', 'planner', 'reviewer'])
  assert.equal(CODING_SPECIALIST_MODES.coder, 'primary')
  assert.equal(CODING_SPECIALIST_MODES.planner, 'primary')
  assert.equal(CODING_SPECIALIST_MODES.reviewer, 'subagent')
  assert.deepEqual(codingSpecialistItems(), ['catalog:coder', 'catalog:planner', 'catalog:reviewer'])
  assert.deepEqual(codingSpecialists(), { default: 'coder', items: codingSpecialistItems() })
  for (const name of CODING_SPECIALIST_NAMES) {
    const read = readSpecialistFile(join(CATALOG_SPECIALISTS, `specialist.${name}.yaml`), name)
    assert.equal(read.error, undefined, `${name}: ${JSON.stringify(read.error)}`)
    assert.equal(read.specialist.name, name)
    assert.equal(read.specialist.version, 1)
    assert.ok(read.specialist.title.length > 0)
    assert.ok(read.specialist.persona.length > 100, 'persona carries the role instructions')
  }
  assert.deepEqual(readSpecialistFile(join(CATALOG_SPECIALISTS, 'specialist.coder.yaml'), 'coder').specialist.delegates_to, ['reviewer'])
})

test('CW3: a coding workspace starts as coder and references the three catalog starters', () => {
  const { home, root, catalogDir } = fresh()
  const made = createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding' })
  assert.equal(made.kind, 'coding')
  assert.equal(made.default_specialist, CODING_DEFAULT_SPECIALIST)
  const text = readFileSync(join(root, 'web-app', '.agent-os', 'workspace.yaml'), 'utf8')
  assert.match(text, /^  default: coder$/m)
  for (const name of CODING_SPECIALIST_NAMES) assert.match(text, new RegExp(`    - "catalog:${name}"$`, 'm'))
  assert.equal(readManifest(join(root, 'web-app')).manifest.specialists.default, 'coder')

  // AC-6: a general workspace has none of the coding fields.
  const plain = createWorkspace({ home, workspaceRoot: root, title: 'Notes' })
  assert.equal(plain.kind, undefined)
  const plainText = readFileSync(join(root, 'notes', '.agent-os', 'workspace.yaml'), 'utf8')
  assert.doesNotMatch(plainText, /specialists:|kind:|lsp:|repos:/)

  // AC-4: all three specialists are offered, as read-only catalog rows for
  // this workspace, and rendered into DSH agent presets.
  const listed = listSpecialists({ home, workspaceRoot: root, catalogDir })
  const coding = listed.filter((row) => row.workspace_id === made.id)
  assert.deepEqual(coding.map((row) => row.name), CODING_SPECIALIST_NAMES)
  assert.ok(coding.every((row) => row.layer === 'catalog' && !row.error))
  const rendered = renderSpecialistsPatch({ home, workspaceRoot: root, catalogDir })
  assert.equal(rendered.ok, true, rendered.message)
  for (const name of CODING_SPECIALIST_NAMES) {
    assert.match(rendered.text, new RegExp(`id: ws-web-app--${name}`))
  }
  assert.match(rendered.text, /name: "@deepseek-ai\/dsh-agent-preset"/)
})

test('CW3: switching a workspace back to general removes the coding starters', () => {
  const { home, root, catalogDir } = fresh()
  const made = createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding' })
  const before = renderSpecialistsPatch({ home, workspaceRoot: root, catalogDir })
  assert.match(before.text, /id: ws-web-app--coder/)
  const back = updateWorkspace({ home, workspaceRoot: root, id: made.id, kind: 'general' })
  assert.equal(back.kind, 'general')
  const text = readFileSync(join(root, 'web-app', '.agent-os', 'workspace.yaml'), 'utf8')
  for (const field of ['specialists:', 'kind:', 'lsp:', 'repos:', 'toolchains:']) {
    assert.ok(!text.includes(field), `general manifest still has ${field}`)
  }
  const after = renderSpecialistsPatch({ home, workspaceRoot: root, catalogDir })
  assert.ok(!after.text.includes('ws-web-app--coder'), 'no coding presets for a general workspace')

  // Switching back to coding adds them again; a person's own specialists are
  // not removed by a kind switch.
  const again = updateWorkspace({ home, workspaceRoot: root, id: made.id, kind: 'coding' })
  assert.equal(again.kind, 'coding')
  assert.equal(readManifest(join(root, 'web-app')).manifest.specialists.default, 'coder')
  const own = updateWorkspace({ home, workspaceRoot: root, id: made.id, default_specialist: 'reviewer', hasDefaultSpecialist: () => true })
  assert.equal(own.error, undefined)
  updateWorkspace({ home, workspaceRoot: root, id: made.id, kind: 'general' })
  const kept = readManifest(join(root, 'web-app')).manifest.specialists
  assert.equal(kept.default, 'reviewer', 'a person-default set explicitly survives the switch')
})

test('CW3: a caller may supply its own specialists for a coding workspace', () => {
  const { home, root } = fresh()
  const made = createWorkspace({
    home, workspaceRoot: root, title: 'Web app', kind: 'coding',
    specialists: { default: 'reviewer', items: ['catalog:reviewer'] },
  })
  assert.equal(made.default_specialist, 'reviewer')
  assert.deepEqual(readManifest(join(root, 'web-app')).manifest.specialists.items, ['catalog:reviewer'])
})
