// CW3: the guard permission table for coding workspaces.
// Spec: docs/dsh_specs/dsh-coding-workspace.md "Guard plugin permission rules
// (coding)", plus the OpenCode Console tool->permission mapping in "How
// OpenCode sets up a person's environment" (MIT, credited there), and
// dsh-sandboxes-sharing-security.md "Layer A: agentos-guard DSH plugin".
//
// The Cordis plugin itself is a catalog harness bundle. Until the catalog
// ships it, the permission table and the decision function live here so they
// are testable offline; `guardRow()` is the patch row that hands the table to
// the plugin when DSH_GUARD_PLUGIN names one. Nothing here loads a plugin,
// starts a process, or reads a secret.

import { CODING_DEFAULT_SPECIALIST } from './coding-presets.mjs'

/** Name of the catalog harness bundle that will own the tools/pre-execute hook. */
export const GUARD_PLUGIN_NAME = '@jolearningusa/dsh-agentos-guard'
export const GUARD_ROW_ID = 'agent-os-guard'

/** DSH tool -> OpenCode permission vocabulary. Unknown tools are opaque. */
export const TOOL_PERMISSIONS = {
  read: 'read', glob: 'read', grep: 'read', lsp: 'read',
  write: 'edit', edit: 'edit', apply_patch: 'edit',
  bash: 'shell', shell: 'shell',
  web_fetch: 'webfetch', webfetch: 'webfetch',
  subagent: 'subagent',
  run_code: 'opaque', workflow: 'opaque',
}

/** Hosts a coding session may fetch, as in the sandbox egress rules. */
export const WEBFETCH_ALLOW_HOSTS = [
  'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'crates.io',
  'static.crates.io', 'docs.rs', 'developer.mozilla.org', 'nodejs.org',
  'docs.python.org', 'doc.rust-lang.org', 'en.cppreference.com',
]

/**
 * The defaults for coding workspaces, serializable into the coding patch as
 * plain YAML (no !!js tags). Specialist overrides use the same vocabulary;
 * an unknown specialist gets the coder defaults.
 */
export const GUARD_PERMISSIONS = {
  read: { tools: ['read', 'glob', 'grep', 'lsp'], default: 'allow' },
  edit: { tools: ['write', 'edit', 'apply_patch'], default: 'allow' },
  shell: {
    tools: ['bash', 'shell'], default: 'allow',
    denyCommands: ['git push --force', 'rm -rf /', 'writes outside /workspace/<slug>'],
  },
  external_directory: { default: 'deny' },
  opaque: {
    tools: ['run_code', 'workflow', 'terminal_*'],
    default: 'deny', sandbox: 'allow',
  },
  webfetch: { tools: ['web_fetch', 'webfetch'], default: 'allow-list', allowHosts: WEBFETCH_ALLOW_HOSTS },
  subagent: { tools: ['subagent', 'subagent_*'], default: 'allow' },
  specialists: {
    coder: {},
    planner: { editOnly: ['.agent-os/plans/'], deny: ['shell', 'opaque', 'subagent'] },
    reviewer: { deny: ['edit', 'opaque', 'subagent'], shellOnly: ['git diff', 'git log'] },
  },
}

const DENY = (permission, reason, specialist) => ({ decision: 'deny', permission, specialist, reason })
const ALLOW = (permission, specialist) => ({ decision: 'allow', permission, specialist, reason: '' })

/** Relative path inside the workspace, or null when it is outside. */
export function workspaceRelative(path, workspaceRoot) {
  const p = String(path ?? '').replaceAll('\\', '/')
  const root = String(workspaceRoot ?? '').replace(/\/+$/, '')
  if (!p) return ''
  if (!root) return p.startsWith('/') ? null : p
  if (p === root) return ''
  if (p.startsWith(`${root}/`)) return p.slice(root.length + 1)
  return p.startsWith('/') ? null : p
}

/** A path outside the session folder needs `external_directory` (deny). */
export function permissionFor(tool, { path, workspaceRoot } = {}) {
  const rel = workspaceRelative(path, workspaceRoot)
  if (rel === null || rel === '..' || rel.startsWith('../') || rel.includes('/../')) {
    return 'external_directory'
  }
  const name = String(tool ?? '')
  if (name.startsWith('terminal_')) return 'opaque'
  if (name.startsWith('subagent')) return 'subagent'
  if (name.startsWith('mcp__')) return 'mcp.use'
  return TOOL_PERMISSIONS[name] ?? 'opaque'
}

function forcePush(command) {
  return /\bgit\s+push\b/.test(command) && /--force\b/.test(command) && !/--force-with-lease\b/.test(command)
}

/** Shell commands that would write outside the workspace or wreck the host. */
function deniedShell(command, workspaceRoot) {
  if (forcePush(command)) return 'git push --force is not allowed'
  if (/\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/.test(command)) return 'rm -rf / is not allowed'
  if (!/(?:>|>>|\btee\b|\bcp\b|\bmv\b|\bmkdir\b|\btouch\b|\bsed\s+-i\b)/.test(command)) return ''
  for (const token of command.match(/(?<![\w.-])\/[^\s'";|&>]+/g) ?? []) {
    if (token !== workspaceRoot && !token.startsWith(`${workspaceRoot}/`)) {
      return `writes outside ${workspaceRoot || '/workspace/<slug>'} are not allowed`
    }
  }
  return ''
}

function hostOf(command) {
  const match = String(command ?? '').match(/https?:\/\/([^/\s'"]+)/i)
  return match ? match[1].toLowerCase() : ''
}

/**
 * Decide one tool call. Returns a model-visible reason on every denial.
 * `sandbox` is false on the DSH host (until sandboxd exists), true in a
 * sandbox; opaque code is allowed only there.
 */
export function guardDecision({
  specialist = CODING_DEFAULT_SPECIALIST, tool, path, command = '',
  workspaceRoot = '', sandbox = false,
} = {}) {
  const permission = permissionFor(tool, { path, workspaceRoot })
  const rules = GUARD_PERMISSIONS.specialists[specialist] ?? GUARD_PERMISSIONS.specialists.coder
  const deny = (reason) => DENY(permission, reason, specialist)
  const allow = () => ALLOW(permission, specialist)

  if (permission === 'external_directory') {
    return deny(`path is outside the workspace (${GUARD_PERMISSIONS.external_directory.default})`)
  }
  if (permission === 'opaque') {
    if (rules.deny?.includes('opaque')) return deny(`${specialist} may not run opaque code`)
    return sandbox ? allow() : deny('opaque code is denied on the DSH host until sandboxd exists')
  }
  if (permission === 'webfetch') {
    const host = hostOf(command || path)
    if (!host) return deny('webfetch needs a URL in the egress allow-list')
    const ok = WEBFETCH_ALLOW_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
    return ok ? allow() : deny(`${host} is not in the webfetch allow-list`)
  }
  if (permission === 'shell') {
    if (rules.deny?.includes('shell')) return deny(`${specialist} may not run shell commands`)
    if (rules.shellOnly) {
      const ok = rules.shellOnly.some((prefix) => String(command).trim().startsWith(prefix))
      return ok ? allow() : deny(`${specialist} may only run ${rules.shellOnly.join(' or ')}`)
    }
    const bad = deniedShell(String(command), workspaceRoot)
    return bad ? deny(bad) : allow()
  }
  if (permission === 'edit') {
    if (rules.deny?.includes('edit')) return deny(`${specialist} is read-only`)
    if (rules.editOnly) {
      const rel = workspaceRelative(path, workspaceRoot) ?? ''
      const ok = rules.editOnly.some((dir) => {
        const base = dir.replace(/\/+$/, '')
        return rel === base || rel.startsWith(`${base}/`)
      })
      return ok ? allow() : deny(`${specialist} may write only to ${rules.editOnly.join(', ')}`)
    }
    return allow()
  }
  if (permission === 'subagent' && rules.deny?.includes('subagent')) {
    return deny(`${specialist} may not delegate`)
  }
  return allow()
}

/** The patch row that hands the table to the catalog guard bundle. */
export function guardRow(pluginName = GUARD_PLUGIN_NAME) {
  return { id: GUARD_ROW_ID, name: pluginName, config: { permissions: GUARD_PERMISSIONS } }
}
