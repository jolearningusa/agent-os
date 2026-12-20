// Workspace icons for DSH's sidebar host routes (slice W4).
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md (Icons, W4)
//
// Reads only this person's DSH home and workspace folders. Same type, size,
// path and SVG rules as `/m/workspaces/icon`.
import { existsSync } from 'node:fs'
import { listWorkspaces, workspaceIcon } from './workspaces.mjs'

function roots() {
  const home = process.env.DSH_HOME || '/data/dsh-home'
  const workspaceRoot = process.env.DSH_WORKSPACE_ROOT || '/workspace'
  const catalogDir = process.env.PLATFORM_CATALOG_DIR
    || (existsSync('/opt/agent-os/catalog') ? '/opt/agent-os/catalog' : '')
  return { home, workspaceRoot, catalogDir }
}

/** Workspaces of this DSH process: id, path, icon, icon kind. */
export function dshWorkspaceList(overrides = {}) {
  const { home, workspaceRoot, catalogDir } = { ...roots(), ...overrides }
  return listWorkspaces({ home, workspaceRoot, catalogDir }).map((row) => ({
    id: row.id,
    path: row.path,
    icon: row.icon,
    icon_kind: row.icon_kind,
  }))
}

/** Icon bytes for one workspace id, or undefined. */
export function dshWorkspaceIcon(id, overrides = {}) {
  const { home, workspaceRoot, catalogDir } = { ...roots(), ...overrides }
  return workspaceIcon({ home, workspaceRoot, catalogDir, id })
}
