// CW3: the three coding specialists (docs/dsh_specs/dsh-coding-workspace.md,
// "Coding specialists (agent presets)"). They ship as read-only catalog
// starters in docker/catalog/specialists/ and are copied into the catalog's
// `specialists/` layer by scripts/platform/fetch-catalog.sh. A person or a
// workspace can copy one into their own layer and override it like any other
// specialist; the names here are the stable ids the guard rules use.
export const CODING_SPECIALIST_NAMES = ['coder', 'planner', 'reviewer']

/** OpenCode's build/plan/reviewer modes, kept next to the presets for reference. */
export const CODING_SPECIALIST_MODES = {
  coder: 'primary',
  planner: 'primary',
  reviewer: 'subagent',
}

export const CODING_DEFAULT_SPECIALIST = 'coder'

/** `specialists.items` of a coding workspace manifest. */
export function codingSpecialistItems() {
  return CODING_SPECIALIST_NAMES.map((name) => `catalog:${name}`)
}

/** The manifest fragment userd writes for a new coding workspace. */
export function codingSpecialists() {
  return { default: CODING_DEFAULT_SPECIALIST, items: codingSpecialistItems() }
}
