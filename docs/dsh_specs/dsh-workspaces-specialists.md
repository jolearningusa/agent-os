# Workspaces, specialists and the plugin catalog

Status: Draft (W0 + plugin sync & unpacker + W5 overlay + W1 workspaces + W2 workspace skills + W3 specialists + W4 delegation + W6 layered memory) · Owner: Claude (thread "Spec plugin, skill and workspace specialists") ·
Related: [Multi-user agent platform on DSH](dsh-multi-user-platform.md),
[One DSH per person](dsh-per-user.md),
[Conversation list](dsh-conversation-list.md),
[DSH sandboxes, shared sessions and the security manager](dsh-sandboxes-sharing-security.md)

Date: 2026-12-17; amended 2026-12-18 (`catalogd` moves to llm-agents, written in Rust;
load `@jolearningusa/dsh-catalog` into the web profile; C1b enable/disable
routes on the loopback forwarder); amended 2026-12-19 (C3 pin, team
membership file, and the Team Publishing panel on `/m/catalog`;
admin identity, sources, updates, approve, and install-request screens;
plugin-file Path B publishing; `DSH_BUNDLED_SKILL_DIR` switches to
`.catalog-skills`); amended 2026-12-19 (W5 Discover overlay: catalog index
only, no fallback registries); amended 2026-12-19 (W1: workspace manifests,
`/m/workspaces`, icons on gate pages, conversation list grouped by
workspace, Agent Cloud sidebar entry); amended 2026-12-19 (W2 remainder:
workspace skills and plugins on `/m/workspaces`, AC-3 `.dsh/skills`
override); amended 2026-12-19 (W3: specialist schema, `/m/specialists`,
preset rendering, workspace default specialist, AC-5, AC-9); amended 2026-12-19 (W4: delegation limits, nested sub-agent rows, specialist names on the conversation list, preset picker filtered by workspace, workspace icons in DSH's sidebar, AC-6, AC-7); amended 2026-12-19 (W6: `agent-os-memory` MCP server, layered person/workspace/thread memory, AC-10).

## Terms

The user's glossary (2026-12-17). This spec, the code and the UI use these
words with these meanings only. In particular, **plugin** means a
Claude/OpenAI-style bundle of skills, tools and so on; DSH's Cordis plugins
are **harness plugins**.

| Term | What it is | Computer analogy | Typical form |
|---|---|---|---|
| Tool | An atomic action: one function with input parameters and a result | System call, instruction | The JSON Schema of `read_file`, `bash_exec`, `web_search` |
| Skill | Domain knowledge and a workflow that teach the model how to combine tools (not necessarily code) | Operations manual, macro | A `SKILL.md` folder; prompts and references loaded on demand (progressive disclosure) |
| Connector | The layer to an outside system that wraps login and protocol translation | Network interface | OAuth plus REST/GraphQL mapping (Notion, Gmail, Jira) |
| MCP server | A standard local or remote server that exposes tools, resources and prompts | USB bus protocol | A process or remote SSE/HTTP service speaking the Model Context Protocol |
| Hook | A script or callback fired deterministically at a point in the agent's lifecycle, without the model deciding | Kernel interrupt, trigger | `PreToolUse` (safety check before a tool runs), `PostToolUse` (run eslint after an edit) |
| Subagent | An isolated worker with its own context window and a smaller tool set | Child process, coroutine | A worker the main agent sends to do a code review or a repo-wide search |
| Plugin | A packaged collection of the above (skills, MCP servers, hooks, subagents, commands) that installs as one unit | Application package | A Claude Code plugin (`.claude-plugin/plugin.json`) or OpenAI Codex plugin (`.codex-plugin/plugin.json`) folder |
| Harness plugin | A module that extends the host application itself: UI, lifecycle services, storage, event bus | Kernel driver | A DSH Cordis plugin, a VS Code extension |

Two terms of our own build on these:

| Term | What it is |
|---|---|
| Workspace | A project: a folder with its own instructions, icon, plugins, skills and tools |
| Specialist | The role a thread runs as: persona, model, allowed skills and tools, and which subagents it may use. Rendered as a DSH agent preset |

## In short

The user's model (2026-12-17): **a workspace is a project, and each thread
inside a workspace is a specialist.**

- The **server** keeps one curated **catalog** of plugins, skills and tools
  (MCP servers), pulled in from outside sources by an admin and pinned.
- Each **person** picks their own defaults from that catalog and can add
  their own skills.
- Each **workspace** (project) has an icon, its own instructions, and its own
  skills, plugins and tools. It **inherits** the person's defaults and adds
  or overrides.
- Each **thread** in a workspace runs as one **specialist**: a named role with
  a persona, a model, and the skills and tools it needs. A specialist can
  **delegate** to sub-agents (other specialists) and gets their report back.
- Memory follows the same layering: person, workspace, thread.

Almost all of this maps onto features DSH already has, so the first slices
need no DSH patch:

| Our concept | DSH feature it maps to | DSH source |
|---|---|---|
| Server catalog of skills | Bundled skill root (`DSH_BUNDLED_SKILL_DIR`, rank 600) | `packages/skill/skill-filesystem` |
| Server catalog of plugins (bundles) | Unpacked into what DSH already reads: skills into the bundled skill root, `.mcp.json` into MCP client rows, `hooks/hooks.json` into the Claude Code hooks bridge, `agents/` into agent presets | `packages/skill/skill-filesystem`, `packages/mcp/mcp-client`, `packages/experimental/hooks-claude-code`, `packages/preset/agent-preset` |
| Server catalog of harness plugins | Plugin market index format 1 (`plugin-market` row, `indexes`) | `packages/boot/plugin-market`, `packages/util/plugin-market-index` |
| Person's skills | User skill root `<DSH_HOME>/skills` (rank 400) | `packages/skill/skill-filesystem` |
| Person's harness plugins | The person's DSH profile (one per container) | `packages/boot/plugin-manager` |
| Workspace | DSH workspace record (id, path, title, sessions) | `packages/workspace/workspace` |
| Workspace skills | Project skill root `<workspace>/.dsh/skills` (rank 100) | `packages/skill/skill-filesystem` |
| Workspace instructions | `AGENTS.md` at the workspace root | DSH system prompt context |
| Specialist | Agent preset (persona, child Cordis rows, skills, MCP servers in the preset's own scope) | `packages/preset/agent-preset`, `packages/preset/persona` |
| Thread runs as a specialist | A session is created with an agent preset id | `session-controller` `create` |
| Delegation to sub-agents | `tool-subagent` with `allowedAgentPresets` | `packages/subagent/tool-subagent` |
| Tools such as memory | MCP client rows (`dsh-mcp-client`), per scope | `packages/mcp/mcp-client` |
| Hooks | Claude Code `hooks.json` bridge (`dsh-hooks-claude-code`) | `packages/experimental/hooks-claude-code` |

What we add is small: a catalog, an unpacker that turns plugins into those
DSH pieces, a workspace manifest file, a step that turns manifests into DSH
presets, icons, and pages in the gate.

## Purpose

Today every person gets one DSH with whatever skills and harness plugins the image
ships. There is no way to say "this project uses these tools", "this thread is
my tax specialist", or "install this skill for me but not for everyone". The
user wants a plugin and skill system with three layers (server, person,
workspace), workspaces that look and act like projects, and threads that act
as specialists who can hand work to sub-agents.

This spec also answers the user's question of how sessions are organized in
the DSH Docker setup ([Sessions in Docker](#how-sessions-are-organized-in-docker)).

## Scope and non-goals

In scope:

- The server catalog: where it lives, how outside plugin repo sources are
  configured, browsed, unpacked and updated, and how people's DSH containers
  see it.
- Team skill/plugin publishing and maintenance: both git-backed (checking into
  `llm-agents` or a git repo an admin has registered as a source) and
  `catalogd`-managed self-service.
- Layering and inheritance: platform, team, person, workspace, specialist.
- The workspace manifest, workspace icons, and specialists.
- Delegation between specialists and how sub-agent work is reported.
- Memory as the first "tool" using the same layers.
- The folder layout of sessions and workspaces in the per-person containers.
- Rollout slices.

Non-goals:

- Team (shared) workspaces. Workspaces belong to one person until the team
  slice (M3) of the platform spec. The manifest format is ready for it.
- Public sign-up or an uncurated public plugin store. In W2 only server
  admins register external repo sources or promote plugins to server-wide
  scope. Team maintainers publish only to their own team, through `catalogd`
  or by checking into `llm-agents` or a repo source an admin has registered.
- Slack, email, or other push channels for plugin update notices. W2 shows
  those notices only on `/m/catalog`.
- Running untrusted harness plugin code. Harness plugins and mods run in-process with the
  DSH container's full authority (`docs/subsystems/claude-code-mods.md` in DSH),
  so only reviewed harness plugins enter the catalog. Plugin hooks run as
  commands and get the same review.
- Forking DSH's web UI. Icons and the workspace picker inside DSH use the
  existing slot and patch approach from PR 90.

## Decision on the "plugin server"

On 2026-12-16 the answer to "do we need a plugin server?" was no: harness plugins
ship in the image, and the `llm-agents` repo serves as the skill marketplace.
The new ask changes that, because it needs (1) a server-side copy of outside
plugins from admin-configured repo sources, with browsing, unpacking and
upstream update notifications, (2) a choice per person and per workspace, and
(3) team-scoped skill/plugin publishing.

| Option | What it is | Verdict |
|---|---|---|
| A. Keep baking everything into the image | Every person and workspace gets everything | Rejected: no per-person or per-workspace choice; a skill change needs a deploy |
| **B. Git catalog repos (`llm-agents` + admin-configured repo sources) synced on the server, plus `catalogd` (W2) for browsing, unpacking, update checks, per-person choices and team publishing** | Plugins, skills, MCP definitions and a harness-plugin market index in git (plus versioned `catalogd`-managed team bundles); reviewed/approved before unpacking; DSH containers see only a read-only mount | **Chosen.** No new database; DSH reads it through features it already has |
| C. Full package registry (Verdaccio or similar) from day one | Private npm registry for harness plugin packages | Later, only when the first npm harness plugin is adopted (slice W5). Skills and MCP definitions are files, not npm packages |
| D. Use an outside marketplace directly from each DSH | Each container reaches the internet to install | Rejected: breaks the egress allow-list (sandboxes spec, layer D) and gives no review step |

## Layers and inheritance

Four layers, from widest to narrowest. A narrower layer adds to the wider
ones and wins on a name clash.

```text
 platform catalog  (admin-curated, read-only to people)
        │  person enables items
        ▼
 person defaults   (~/.dsh: skills/, profile, specialists/)
        │  every workspace inherits
        ▼
 workspace         (<workspace>/.agent-os/workspace.yaml, .dsh/skills/, AGENTS.md)
        │  each thread picks one
        ▼
 specialist        (persona, model, skill allow-list, tools, sub-agents)
```

| Kind of item | Platform | Person | Workspace | Specialist | Clash rule |
|---|---|---|---|---|---|
| Skills (`SKILL.md`) | Catalog `skills/`, mounted read-only as the bundled root | `<home>/skills/` (own and enabled catalog skills) | `<ws>/.dsh/skills/` | `skills.allow` list narrows what the thread sees | DSH rank: workspace (100) beats person (400) beats platform (600) |
| Plugins (bundles) | Catalog `catalog/plugins/` | Enabled on the Catalog page, or the person's own in `<home>/plugins/` | `plugins:` in the manifest | `plugins.allow` list | Unpacked into the rows above and below; a name clash inside follows that row's rule |
| Harness plugins (Cordis) | Catalog `catalog/harness-plugins/` and market index | Person's profile (installed from the index or made in Creator mode) | `harness_plugins:` in the manifest | Child rows of the specialist's preset | Same row id: narrower layer's config wins (rendered into the preset) |
| Hooks | From enabled plugins | From the person's plugins | From the workspace's plugins | From the specialist's plugins | All run, widest first; a `deny` from any hook blocks the call |
| MCP servers (tools, memory) | Catalog `mcp/<name>.yaml` | Enabled in the person's profile | `mcp:` in the manifest | `mcp.allow` list | Same server name: narrower layer wins |
| Instructions | Platform persona (deployment) | `<home>/AGENTS.md` | `<ws>/AGENTS.md` | `persona:` prefix | All apply, narrowest last |
| Model | Server default (`OLLAMA_MODEL`) | Person's default | `model:` in the manifest | `model:` on the specialist | Narrowest set value wins; a person can still change it in the chat |
| Memory | None | `<home>/memory/` | `<ws>/.agent-os/memory/` | Thread notes in the session log | All are readable; writes go to the layer the tool names |

Removing an inherited item: a workspace or specialist can list
`skills.deny`, `plugins.deny`, `harness_plugins.deny` or `mcp.deny`. Deny always beats allow.

### Harness plugins a person makes themselves

DSH's Creator mode (the `cordis` preset) ships the skill
`cordis-plugin-development`, with `decoration` and `mcp` templates. With it the
agent writes a harness plugin in the workspace and installs it into the person's own
DSH profile through `plugin_manager` (`install_bundle`). That is the person
layer: it changes only that person's DSH, in their own container, and
survives restarts because the profile is in their home. We keep it on.

To share such a harness plugin, the person (or their agent) moves it to
llm-agents `catalog/harness-plugins/<name>/` in a pull request; after review it appears in
everyone's Discover tab (W5). A self-made harness plugin runs with the full authority
of its owner's container, which already holds only that person's data, so it
needs no review until it is shared.

### Compatibility rule

Everything in the catalog uses DSH's own formats, unchanged, so what an agent
makes with DSH's built-in skills and what the catalog holds are the same
thing:

| Item | Format in llm-agents | Checked by |
|---|---|---|
| Skill | `shared/skills/<name>/SKILL.md`, kebab-case `name` equal to the folder (DSH's skill identity rule) | `fetch-catalog.sh` skips anything else (W0); llm-agents CI (W2) |
| Plugin | `catalog/plugins/<name>/` in the Claude Code plugin layout: `.claude-plugin/plugin.json`, `skills/`, `agents/`, `hooks/hooks.json`, `.mcp.json`. An OpenAI Codex manifest (`.codex-plugin/plugin.json`, same `skills/` and `.mcp.json`) is accepted too | The unpacker refuses anything else; a test loads a sample plugin's skills, MCP server and hooks in a DSH build (W2) |
| Harness plugin | `catalog/harness-plugins/<name>/` is the same bundle directory Creator mode writes (`package.json` with the bundle declaration, `cordis.patch.yml`, host and client files), so `plugin_manager install_bundle` takes it as is | DSH's `dsh-plugin-market-index` validator on `index.json`, and a test install in a DSH build (W5) |
| Harness plugin index | `catalog/index.json`, DSH market index format 1, git sources pinned to a commit with `path: catalog/harness-plugins/<name>` | Same validator (W5) |
| MCP server | `catalog/mcp/<name>.json` holds exactly the `dsh-mcp-client` config fields | Rendered into a Cordis row and loaded in a DSH build (W3) |

We add no fields DSH does not know to these files. Our own data (opt-in
flags, icons, specialists) lives in separate files under `catalog/`.

## The catalog

### What it holds

The catalog is the **`jolearningusa/llm-agents` repo** (user decision
2026-12-17). Skills stay where llm-agents already keeps them; everything else
gets its own sub-directory, `catalog/`:

```text
llm-agents/
  shared/skills/<name>/SKILL.md  # skills, as today (knowledge, learnings, logs beside them)
  catalog/
    catalog.json                 # every non-skill entry, its source and pinned version; skill opt-in flags
    plugins/<name>/              # plugins: Claude/OpenAI-style bundles (skills, agents, hooks, .mcp.json)
    harness-plugins/<name>/      # harness plugins: DSH Cordis bundles that are not on npm (git source)
    index.json                   # DSH market index of the harness plugins, format 1 (generated)
    mcp/<name>.json              # MCP server definition: command or URL, env names, no secrets
    specialists/<name>.yaml      # starter specialists people can copy
    icons/                       # icons for workspaces and specialists
  catalogd/                      # catalogd service (Rust), own CI; spec in docs/specs/catalogd.md
```

Changes reach the catalog the usual way: a pull request to llm-agents,
reviewed and merged. Merging is the "accept" step. The server takes a branch
(default `main`) on each deploy.

On the server the catalog is `<data>/catalog/` (`~/agent-os-data/catalog/`
live, `~/agent-os-staging-data/catalog/` staging), filled by
`scripts/platform/fetch-catalog.sh`:

```text
<data>/catalog/
  repo/              git checkout of llm-agents at CATALOG_REF (default main)
  skills/            copy of each valid skill from repo/shared/skills and unpacked plugins, without logs/
  plugins/           copy of each valid plugin from repo/catalog/plugins (read-only mount for ${CLAUDE_PLUGIN_ROOT} and hooks)
  plugins.patch.yml  generated Cordis --patch overlay for unpacked MCP servers, hooks and agent presets (present only when non-empty)
```

A deploy keeps what admins installed on `/m/catalog` (user decision
2026-12-25; before, each deploy removed those plugins while the page still
listed them as installed). `catalogd` records installs in
`<data>/catalog/sources.json` and `installed.json`; the fetch and the unpacker
read both, leave those plugin and skill folders in place, and keep an opt-in
plugin opt-in. A plugin or skill of the same name in the repo wins. If either
file is damaged, the fetch stops and the current skills and plugins stay.

Only folders DSH accepts are copied: a kebab-case name, a `SKILL.md`, and the
same `name:` in its front matter. `README.md` and `_template` are left out.
Plugins under `repo/catalog/plugins/<name>/` must carry either
`.claude-plugin/plugin.json` (Claude Code) or `.codex-plugin/plugin.json`
(OpenAI Codex / ChatGPT) and pass path-safety checks (no symlinks escaping the
plugin root). `scripts/platform/unpack_plugins.py` unpacks each default-enabled
plugin into `skills/`, `plugins/<name>/` and plain-YAML `- insert:` rows in
`plugins.patch.yml` (no `!!js` tags; MCP rows set `failOnStartupError: false`;
Claude hooks use `@deepseek-ai/dsh-hooks-claude-code` and Codex hooks use
`@deepseek-ai/dsh-hooks-codex`). Loose skills in `shared/skills/` win on a
skill-name clash. Folders are updated in place, so running containers see new
skills without a restart. A failed fetch keeps the current catalog and does not
stop the deploy.

An entry in `catalog/catalog.json` (W2 onward):

```json
{
  "name": "memory",
  "kind": "mcp",
  "source": "catalog/mcp/memory.json",
  "default_for": "everyone"
}
```

A skill with no entry is `default_for: everyone`; an entry with
`"default_for": "opt-in"` makes it a choice on the Catalog page.

### Which formats are portable

Plugins in the Claude/OpenAI sense are portable: Claude Code and OpenAI
Codex use nearly the same folder (skills in `skills/`, MCP servers in
`.mcp.json`), and their public marketplaces are git repos. There is no
public store for harness plugins: DSH's Cordis bundles run only in DSH, and
the market index format is a JSON file anyone hosts. The catalog therefore
leans on the portable formats:

| Format | Works in | Catalog use |
|---|---|---|
| Plugins (bundles) | Claude Code, OpenAI Codex; DSH through our unpacker | How skills, tools and hooks that belong together are shipped |
| Skills (`SKILL.md` folders) | DSH, Claude Code, Codex and others | Main content; most entries |
| MCP servers | Any MCP client (DSH, Claude Code, Hermes, ...); listed in the open MCP Registry | Tools such as memory |
| Hooks (`hooks.json`) | Claude Code; DSH through `dsh-hooks-claude-code` (command hooks) | Inside plugins, after review |
| Claude Code mods | Claude Code; DSH through its mods bridge (with the gaps in its `claude-code-mods` doc) | Only after review |
| Harness plugins (Cordis bundles) | DSH only | Only to change DSH itself (UI, services), where no plugin can |

### Where items come from

| Source | Kind | How it enters the server catalog |
|---|---|---|
| Our own skills | Skills | Written in `llm-agents` `shared/skills/` directly |
| Claude Code and OpenAI Codex plugin marketplaces, other skill repos | Plugins, skills; mods only after review | Either (a) `scripts/platform/catalog_sync.py` copies a pinned commit's plugin folders into `llm-agents` `catalog/plugins/` in a PR, or (b) an admin registers the repo as a configured source in `catalogd`, browses its plugins on `/m/catalog`, and explicitly unpacks a pinned commit onto the server |
| Team skill sets & plugins | Skills, plugins | Either (a) checked directly into `llm-agents`, or into another git repo an admin has registered as a source, via PR and synced by `catalogd`, or (b) published and maintained by team maintainers via `catalogd` / `/m/catalog` (see [Team skill and plugin publishing](#team-skill-and-plugin-publishing)). Team maintainers do not register repo sources in W2 |
| npm packages with harness plugins | Harness plugins | Pinned `name@version` in `index.json`; installed from npm, later from the local registry (W5) |
| MCP server projects | MCP servers | A definition file written by the admin; the server binary goes in the DSH image or a sandbox |

Pulling from outside into `llm-agents` is handled by
`scripts/platform/catalog_sync.py` (in `agent-os`), which a person or agent
runs against an `llm-agents` checkout to download an open-source Claude Code or
OpenAI Codex/ChatGPT plugin (a whole repo or a subpath in a marketplace repo),
pin its commit in `catalog/catalog.json`, and copy it into
`catalog/plugins/<name>/`. Its result is a pull request to `llm-agents`.

### External plugin repo sources, browsing, unpacking and update notifications

Besides the `llm-agents` repo fetched on deploy, a server admin can register
outside git plugin repos as sources in `catalogd`, browse their plugins on
`/m/catalog`, unpack a chosen plugin at an exact commit, and see an
in-app notice when upstream moves. Nothing is installed or upgraded without an
admin's explicit step, plugins with hooks or `.mcp.json` need the admin to see
and confirm them first, and only `catalogd` contacts those remotes, never
people's containers. Decided 2026-12-16: registering a source is
server-admin-only in W2, and update notices stay on `/m/catalog` (no
Slack or email). The details (`sources.json`, mirrors, pinning, update checks,
upgrade and rollback) are in the
[`catalogd` spec](https://github.com/jolearningusa/llm-agents/blob/main/docs/specs/catalogd.md#external-plugin-repo-sources-browsing-unpacking-and-update-notifications).

### Team skill and plugin publishing

Teams publish their own skills and plugins in two ways that share the same
formats and validation: **Path A**, a reviewed PR to `llm-agents` or to a repo
an admin registered as a source; and **Path B**, self-service upload on
`/m/catalog` that `catalogd` stores as immutable revisions, skill-only by
default (hooks or `.mcp.json` are quarantined until an admin approves them).
Team membership and roles come from the gate. Team entries override platform
ones for that team's members; inside a team, a Path A entry wins and a
clashing Path B publish is refused. Details, storage and the precedence rules
are in the
[`catalogd` spec](https://github.com/jolearningusa/llm-agents/blob/main/docs/specs/catalogd.md#team-skill-and-plugin-publishing).

### How people's containers see it

- `userd` mounts `<data>/catalog/` read-only at `/opt/agent-os/catalog` in
  every `dsh-<id>` container, once `skills/` exists (W0), and sets
  `DSH_CATALOG_PATCH=/opt/agent-os/catalog/plugins.patch.yml`.
- `docker/dsh/entrypoint.sh` passes `--patch "$DSH_CATALOG_PATCH"` to DSH when
  that file exists and is non-empty, alongside any platform model patch.
- W0: `DSH_BUNDLED_SKILL_DIR=/opt/agent-os/catalog/skills`, so everyone gets
  every default catalog skill (both loose skills and skills unpacked from
  plugins).
- W2 (per-person, 2026-12-19): `DSH_BUNDLED_SKILL_DIR=/data/dsh-home/.catalog-skills`, a
  folder of links in the person's own home. `catalogd` rewrites those links
  after each enable or disable. Before `userd` starts the person's container
  it creates `.catalog-skills` if needed and, when `CATALOGD_URL` is set,
  refreshes the links from `GET /people/{id}/enabled` and `GET /entries`,
  using the same path rules as `catalogd`. Each link points into
  `/opt/agent-os/catalog/skills/` (or the person's team directory under
  `/opt/agent-os/catalog/teams/<team-id>/`): entries with
  `default_for: everyone` plus the platform/team ones the person enabled. The
  model's skill list then holds only what the person chose, and no person can
  see what others enabled. A switch takes effect the next time that person's
  container starts. If `catalogd` cannot be reached, `userd` keeps the
  existing links and still starts the container.
- Plugins (bundles) are unpacked by `scripts/platform/unpack_plugins.py` during
  `fetch-catalog.sh` and whenever `catalogd` installs, upgrades, or publishes a
  plugin (and per-person by `userd` once W2 `catalogd` lands):
  their skills join the catalog skill folder, `.mcp.json` servers become
  `dsh-mcp-client` rows, `hooks/hooks.json` is loaded by
  `dsh-hooks-claude-code` (Claude) or `dsh-hooks-codex` (Codex), and
  `agents/*.md` become `@deepseek-ai/dsh-agent-preset` rows.
- For harness plugins, the `plugin-market` row (DSH's custom plugin indexes bundle) is turned on
  with `indexes: [http://catalogd:8075/index.json]` (see
  [Harness plugins](#harness-plugins-register-search-install-w5)), so DSH's own Plugins page
  ("Discover") lists the catalog's harness plugins and installs exact pinned
  versions.
- MCP definitions are rendered into Cordis `dsh-mcp-client` rows by the
  specialist step below.

### Catalog harness plugin in the web profile

`@jolearningusa/dsh-catalog` (llm-agents
`catalog/harness-plugins/dsh-catalog/`) is the Cordis bundle a DSH workspace
uses to search and inspect `catalogd`. Admin source registration, approval,
and pinning stay on `/m/catalog`. After llm-agents C1b, `toggle_skill`
posts `/people/{user}/enable` or `/disable` and `request_install` posts
`/requests`. The loopback forwarder allows those plugin routes, plus the
compatibility aliases `POST` and `DELETE /people/{user}/skills/{name}`.
A `catalogd` that still answers `405` or `501` maps to
`CATALOG_NOT_IMPLEMENTED` in the plugin.

When the mounted catalog checkout contains that bundle,
`docker/dsh/entrypoint.sh` runs `docker/platform/dsh-catalog.mjs` before
`dsh web`:

1. The `web` profile's `dsh.profile.bundles` includes
   `@jolearningusa/dsh-catalog`. A profile that does not exist yet is created
   with the shipped web bundles (`@deepseek-ai/dsh-base`,
   `@deepseek-ai/dsh-web-app`) plus this one. DSH's profile loader applies
   the bundle's `cordis.patch.yml`.
2. The bundle directory is symlinked into that profile's `node_modules`, so
   resolution does not run pnpm and does not use the network. The catalog
   mount stays read-only.
3. DSH disables a bundle whose `engines.dsh` the running build does not
   satisfy. This plugin asks for `>=0.3.0-rc.1`, and the pinned DSH
   (`dsh-v0.3.0-rc.4`) satisfies it, so no exemption is granted. The
   prepare step still grants one only for `@jolearningusa/dsh-catalog@0.1.0`
   on dsh `0.2.2-alpha.2` (the previous pin), so an older image keeps
   working. Any other pair that fails `engines.dsh` is not exempted, and DSH
   disables the rows.
4. The plugin config and the DSH process environment never receive
   `CATALOGD_TOKEN`. `userd` holds that token and bind-mounts a per-person
   directory at `/run/agent-os/catalog-secret` (not under the home or the
   workspace) with the bearer in `token`, mode `0600` — only for the
   platform images, never for a person-chosen custom image
   ([Custom coding image](dsh-coding-image.md)). The prepare step
   reads that file and unlinks it. The mount is a directory because Docker
   treats a bind-mounted file as a mount point, and unlinking a mount point
   fails, which would leave the bearer readable. The prepare step then
   starts a loopback forwarder that keeps the token in memory. The forwarder sets
   `Authorization` and forces `x-agent-os-role: user`. It proxies only
   `GET /healthz`, `GET /entries`, `GET /entries/{id}`, `GET /registries`,
   `POST /people/{user}/enable`, `POST /people/{user}/disable`,
   `POST` and `DELETE /people/{user}/skills/{name}`, and `POST /requests`.
   Other paths, including admin source and pin routes and every
   `/teams/...` write, are refused locally. The forwarder sets
   `x-agent-os-teams` from `AGENT_OS_TEAMS` and ignores any teams header
   the plugin sends. It never sends `X-Agent-OS-Maintainer-Teams`.
   When a token was present, a `--patch` overlay sets the plugin `baseUrl`
   to that forwarder. Otherwise the bundle's own `http://catalogd:8075`
   stays. `userId` comes from `AGENT_OS_USER`. `teams` come from
   `AGENT_OS_TEAMS`.
5. A Docker restart of the same container does not run `userd` again, so
   the deleted token file is still gone and catalog calls fail closed until
   `userd` creates the container again.

`compose.yaml` runs `catalogd` (see [`catalogd`](#catalogd)), so the
plugin's default `http://catalogd:8075` and the forwarder have a real
target on every multi-user server. There is still no compose or smoke path
that boots a DSH profile against `catalogd` in CI; the check is the
in-process forwarder test in
`docker/platform/dsh-catalog.test.mjs`. CI checks this repo out without
submodules, so that test builds a stand-in plugin package. When
`llm-agents` is checked out, the same file also drives this plugin's
client and tool against a stand-in `catalogd`.

### `catalogd`

`catalogd` arrives in W2; W0 needs only the fetch script and the mount.
User decision 2026-12-18: `catalogd` is a **Rust** service in the
**`jolearningusa/llm-agents`** repo (`catalogd/`), with its own CI. Its spec,
[`docs/specs/catalogd.md`](https://github.com/jolearningusa/llm-agents/blob/main/docs/specs/catalogd.md) in llm-agents, is the source of truth for
its HTTP API, storage, sources, team publishing, build and CI. This spec covers
how the platform uses it.

- **API in one line:** `GET /index.json` (the harness-plugin market index, no
  token, people networks only), `GET /healthz`, and a bearer-token API for
  per-person enable/disable, sources, updates and team publishing. Port
  `8075`; the person's id and roles come from the gate, never the request body.
- **How agent-os gets it:** through the `llm-agents` submodule. The submodule
  pin is the `catalogd` version agent-os runs; bumping it is a normal agent-os
  PR. That pin is separate from `CATALOG_REF`, the branch of catalog content
  `fetch-catalog.sh` checks out on each deploy.
- **Running it (llm-agents slice C4, 2026-12-19):** `compose.yaml` has a
  `catalogd` service in the `multiuser` profile, so live and staging both run
  it. It builds from `./llm-agents/catalogd` (image
  `${STACK}-catalogd:local`, built on the server like the DSH image), with a
  fixed container name `${STACK}-catalogd`. It runs as uid 1000, the owner of
  `<data>/catalog` and of people's homes, with a read-only root and `/tmp` in
  memory. Mounts: `<data>/catalog` at `/data/catalog` (read-write: it writes
  `people/<id>/enabled.json` and `requests.json`), the people folder at the
  same path as on the host, like `userd` (`CATALOGD_USERS_DIR`, for
  `.catalog-skills` links), and
  `scripts/platform/` read-only at `/opt/agent-os/scripts`. It is on the
  stack network for the gate, and `userd` joins it to each person's network
  under the alias `catalogd` (`USERD_ATTACH`). The health check opens
  `/healthz` with bash, since the image has no curl. `deploy.sh` runs
  `git submodule update --init llm-agents`, creates `CATALOGD_TOKEN` and
  `PLATFORM_CATALOGD_URL=http://catalogd:8075` in `.env` once, and waits for
  `catalogd` to be healthy. `fetch-catalog.sh` still fills the catalog on
  each deploy and never deletes `people/` or `requests.json`.
- **Plugin validation:** `catalogd` runs this repo's
  `scripts/platform/unpack_plugins.py`, mounted read-only at
  `/opt/agent-os/scripts`, so deploy and `catalogd` share one validator.
- **The page:** `/m/catalog` stays in the gate (Node, like the other
  gate pages) and calls `catalogd` over the internal network. There a person
  switches catalog items on or off for themselves, team maintainers publish
  and maintain their team's plugins, and admins manage sources, unpack
  plugins and see update notices.
- **First version of the page (2026-12-19):** only in per-person mode
  (`USERD_URL` set) and only when `CATALOGD_URL` is set; otherwise the gate
  answers it with a "catalog unavailable" page instead of passing it to DSH.
  - `GET /m/catalog` asks `userd` `POST /whois {email}` for the
    person's id. That call never starts a container and never registers
    anyone; a person who has not opened Agent Cloud yet sees "Open Agent
    Cloud once first". The gate then calls `catalogd` `GET /entries` and
    `GET /people/{id}/enabled` with the bearer token,
    `X-Agent-OS-User: <id>` and `X-Agent-OS-Role: user`. After C3 the same
    calls also send `X-Agent-OS-Teams` and `X-Agent-OS-Maintainer-Teams`
    from `whois`. The person id is
    `userd`'s id (`u` + 12 characters), never the email, so the gate and the
    DSH forwarder name the same person and `.catalog-skills` lands in that
    person's home.
  - The page, titled "Skills, MCP & plugins", lists installed entries in
    sections by kind, in this order: Skills, MCP servers, Plugins, Harness
    plugins (then Specialists and Other when present). Skills, MCP servers
    and Plugins always show, with "None installed yet" when empty. Each row
    shows title, slug, trust tier and description. A skill with
    `default_for` `everyone` or `opt-in` gets an On/Off button; other
    entries say "Set by the admin". JSON clients get `{entries, enabled}`.
  - `?embed=1` is the same page without its own navigation buttons, for
    Agent Cloud's sidebar entry (below); forms and the redirect after a
    switch keep `?embed=1`.
  - `POST /m/catalog` with a form body `skill=<slug>&on=1|0` calls
    `catalogd` enable or disable for the caller only and redirects back
    (303). The gate refuses it (403) unless `Sec-Fetch-Site` is
    `same-origin`, or, without that header, `Origin` names the request's own
    host. The slug must be kebab-case, at most 64 bytes; the body at most
    4 KB.
  - Answers carry `Cache-Control: no-store` and a content-security policy
    that allows only inline styles and forms posting to the same origin,
    with `frame-ancestors 'self'` (and `X-Frame-Options: SAMEORIGIN`) so
    only Agent Cloud on the same address can frame it. All catalog text is
    HTML-escaped. After C3, JSON clients also get `teams`,
    `maintainer_teams` and `published`. A maintainer `POST` may also send
    `action=publish|update|unpublish|rollback` as described below; a switch
    post still uses the 4 KB limit.
- **Discover section (user request 2026-12-19, "we haven't pulled
  plugins/skills from the known public repos"):** `catalogd` already syncs
  the public registries in llm-agents `catalog/registries.json` into
  `discovered` entries, but the page asked only for installed ones. Under
  the installed sections, `/m/catalog` now shows **Discover** for every
  signed-in person:
  - The gate calls `GET /entries?lifecycle=discovered&limit=25&offset=…`
    with optional `q` (at most 100 characters) and `kind` (`plugin`,
    `mcp_server`, `skill`, or all), taken from the page's own query string
    `?q=&kind=&page=`; anything else falls back to the default. It also
    calls `GET /registries` and shows one chip per enabled registry that
    has a snapshot, with its item count.
  - Each row shows title, kind, trust tier, a description cut to 220
    characters, the registries it came from, the skills it bundles (first
    six), and a link to its `https://` repo. Pages of 25 with Previous and
    Next.
  - **Request** posts `action=request&entry_id=<id>` (same-origin, the id
    matches `kind/registry/slug`, at most 256 bytes) and the gate calls
    `catalogd` `POST /requests {entry_id}` as the caller. It redirects back
    to the same search (`#discover`, `?embed=1` kept). A pending request
    shows **Requested** on the row and appears under Install requests,
    where an admin sees it. catalogd `404` → "no longer exists", `409` →
    "already installed".
  - Discover does not install. An admin installs a requested item the
    existing way: register its repo as a source and install a pinned
    commit.
  - JSON clients also get `discover {q, kind, page, total, entries,
    registries}`.

  ![Discover section with registry chips and search](img/catalog-discover.png)

  ![Discover search for pdf plugins after requesting one](img/catalog-discover-requested.png)

- **Catalog in the sidebar (user request 2026-12-19):** Agent Cloud's left
  sidebar has an entry **Skills, MCP & plugins** (skill icon), placed above
  DSH's own plugin entry. It opens a main panel that frames
  `/m/catalog?embed=1` (sandbox: forms, same origin, top navigation
  only on a click). It is added by `docker/dsh/patches/0002-agent-cloud-catalog.patch`
  in `ui-brand-official` (the package the brand patch already owns), with no
  catalog code in DSH. The same patch renames DSH's **Plugins** entry and
  page to **Harness plugins** (English; Chinese "Harness 插件"), matching
  this spec's terms, so people do not confuse the two. Other languages keep
  DSH's text.
  - Admin screens for sources, updates, approve, and install requests
    are specified below.
  - **Framed page colors (user report 2026-12-24):** a page under `/m/`
    shown inside Agent Cloud uses Agent Cloud's theme, not the computer's.
    With a dark computer and a light Agent Cloud the headings were near
    white on white. The frame (`docker/dsh/patches/0007-agent-cloud-frame-theme.patch`)
    writes the shown theme to the cookie `agent_cloud_theme` (`light` or
    `dark`, `path=/m`, so DSH never receives it) before the page loads, and
    loads the current page again when the theme changes. The gate reads the
    cookie only with `?embed=1`. A page is see-through only when it has
    colors for the named theme; without the cookie, or on a page with no
    dark colors, it paints its own background, so text stays readable.

  ![Framed catalog page in a light Agent Cloud on a dark computer](img/framed-colors-light.png)

  ![Framed catalog page in a dark Agent Cloud on a light computer](img/framed-colors-dark.png)

  - After the W2 switch, the page says Agent Cloud loads the skills left on,
    and that a change applies the next time that person's Agent Cloud starts.

  ![Catalog page after per-person skills are switched on](img/catalog-skills-on.png)
- **Team membership (C3, 2026-12-19):** `userd` reads
  `<PLATFORM_USERS_DIR>/teams.json` on each lookup. The file is a JSON
  object of kebab-case team slugs. Each value is
  `{ "members": ["email", ...], "maintainers": ["email", ...] }`. A
  missing or unreadable file means nobody belongs to a team. Emails are
  lowercased. A maintainer is also a member. `POST /whois` returns
  `{ id, teams, maintainer_teams }` plus the admin fields below, and
  still never starts a container.
  The gate sends those slugs as `X-Agent-OS-Teams` and
  `X-Agent-OS-Maintainer-Teams`. `userd` also sets `AGENT_OS_TEAMS` on
  the person's DSH so search can see that person's team entries.
- **Team Publishing panel (C3):** when the caller maintains at least one
  team, `/m/catalog` shows a Team Publishing section under the catalog
  list. For each maintained team it lists Path B plugins from
  `GET /teams/{team}/plugins` and offers skill forms: publish
  (`name`, `skill_md`, `default_for`), update an existing name, unpublish,
  and roll back to an approved version.
  Plugin-file publish (2026-12-19) adds, on the same panel, a publish
  form and an update form for `kind: plugin`. Each form sends `name`,
  `default_for`, and a `files` map:
  `.claude-plugin/plugin.json` (required JSON object), optional
  `skills/<skill>/SKILL.md` (`skill` is kebab-case and matches the
  frontmatter `name`), optional `hooks/hooks.json` (JSON), and optional
  `.mcp.json` (JSON). The gate does not accept other paths from the
  browser. A revision that includes hooks or `.mcp.json` is stored
  quarantined; the list shows that lifecycle, and an admin approves it
  on the Approve screen. The gate refuses a write unless the team is in
  the caller's `maintainer_teams`, the names are kebab-case, and the
  post is same-origin. The body limit for these posts is 64 KB. Catalog,
  `SKILL.md`, and plugin-file text is HTML-escaped.

  ![Catalog page with the empty Team Publishing form](img/catalog-publish-empty.png)

  ![Catalog page after publishing team-notes](img/catalog-publish-listed.png)

  ![Catalog page after publishing a team plugin with hooks](img/catalog-plugin-publish.png)

  ![Admin Approve screen for the quarantined team plugin](img/catalog-plugin-approve.png)

- **Admin identity (2026-12-19):** `userd` reads
  `<PLATFORM_USERS_DIR>/admins.json` on each lookup. The file is a JSON
  array of emails. A missing or unreadable file means nobody is an admin.
  Emails are lowercased.
  **Users-page admins (2026-12-25):** people whose role is `admin` on
  `/m/admin/users` are catalog admins too, so nobody edits a file on the
  server. The gate sends `platform_admin: true` to `POST /whois` when authd
  gave it that role; `userd` treats it like a line in `admins.json`. A role
  taken away there stops working here within about a minute.
  `POST /whois` also returns `admin` (boolean) and,
  when `admin` is true, `admin_teams` (every team slug in `teams.json`).
  The gate sends `X-Agent-OS-Role: admin` only when `whois` says the
  signed-in person is an admin. The browser never chooses the role. The
  DSH loopback forwarder still forces `user`.
- **Admin catalog screens:** when the caller is an admin, `/m/catalog`
  shows these sections under Team Publishing.
  - **Sources:** `GET /sources`, a form to `POST /sources` (`id`, `url`,
    optional `ref`), refresh, delete, and for each source the plugins
    from `GET /sources/{id}/plugins` with an install form (`plugin`,
    40-hex `commit`). Install of a plugin with hooks, `.mcp.json`, or a
    harness plugin first returns catalogd's confirmation payload; the
    page shows that payload and a second post with `confirm_hooks=1`.
  - **Updates:** `GET /updates` lists installed vs available SHA, commit
    subjects, changed files, and whether hooks or MCP changed. Upgrade
    posts `POST /plugins/{name}/upgrade {commit}`; rollback posts
    `POST /plugins/{name}/rollback`. Neither happens automatically.
  - **Approve:** for each team in `admin_teams`, quarantined Path B
    revisions from `GET /teams/{team}/plugins` get an Approve form that
    posts `POST /teams/{team}/plugins/{name}/approve {version}`.
  - **Install requests:** every signed-in person sees `GET /requests`
    (own rows). An admin sees every row. Waiting rows
    come first and carry **Approve** and **Deny** (optional reason, at most
    500 characters) for an admin only (2026-12-25).
    - Approve posts `POST /requests/{id}/approve`. When catalogd answers
      `confirmation required`, the page shows the hooks and MCP servers, and
      the second post carries the same commit with `confirm_hooks=1`, so the
      admin installs what they reviewed.
    - Deny posts `POST /requests/{id}/deny`. The requester sees Denied and
      the reason, and may request the item again.
    - An approved plugin is opt-in: the row says to choose it in a workspace.
    - A refusal (already decided, name taken, nothing to install, no longer
      listed, download failed) is shown in plain words; the request keeps
      its state.
  Admin posts are same-origin, names are kebab-case, and the body limit
  is 64 KB. Catalog text is HTML-escaped. Source refresh and install
  may take up to 60 seconds.

  ![Admin catalog page with sources, updates, approve, and install requests](img/catalog-admin.png)

  ![Admin view of waiting requests with Approve and Deny](img/catalog-approve-waiting.png)

  ![Review of the MCP server before an approved plugin installs](img/catalog-approve-review.png)

  ![The requester sees Installed, and Denied with the reason](img/catalog-approve-result.png)

  ![Member catalog page showing only that person's install request](img/catalog-requests-member.png)

  ![Confirmation page before installing a plugin with hooks](img/catalog-confirm-hooks.png)

## Harness plugins: register, search, install (W5)

DSH already has most of a store for harness plugins. What it lacks is a
store to point at, and the step that builds one.

### What DSH already has

| Piece | What it does | Where in DSH |
|---|---|---|
| Plugins page and `plugin_manager` | Lists, switches on and off, installs and removes harness plugins in the person's profile; installs a spec (npm name, git URL, tarball, folder) with pnpm after checking what it names; updates npm installs to a newer exact version | `packages/boot/plugin-manager`, `packages/client/ui-plugin-manager` |
| Install registries | Each install asks a plan of npm registries: `registry` first, then `fallbackRegistries` (default: npmmirror), never falling back from a private registry to a public one | Plugin manager config; Agent Note "Plugin install registries" |
| Official on-demand catalog | DSH's own optional bundles, shown even when not installed | Plugin manager |
| Market index, format 1 | One JSON file listing installable harness plugins: localized title and description, icon, author, categories, labels, sort keys, versions with `engines.dsh`, and a source per version (npm, or git pinned to a 40-hex commit with a `path`) | `packages/util/plugin-market-index` (validator `parseMarketIndex`) |
| Discover tab and `plugin_market` tool | Reads configured index URLs, searches them (text, category, labels, sort), shows each entry's README, checks DSH compatibility, and installs the exact version through the plugin manager; the agent gets the same search as a read-only tool in Creator mode | `packages/boot/plugin-market`, `packages/client/ui-plugin-market`, `packages/experimental/plugin-market-bundle` (off in shipped profiles) |

What DSH does **not** have: a public index, a registration (publish) step, or
an index generator. Its design note says so on purpose: DSH defines the
format, and whoever runs a market writes the generator.

### What we add

1. **Register** = a pull request to llm-agents. Either a folder
   `catalog/harness-plugins/<name>/` (the bundle as Creator mode writes it:
   `package.json` with the bundle declaration and `engines.dsh`,
   `cordis.patch.yml`, host and client files, optional `locale/` and icon),
   or one entry in `catalog/harness-plugins.json` for a bundle that lives
   elsewhere: an npm `name@version`, or a git URL with a pinned commit and
   path. Review covers the code, since a harness plugin runs with the full
   authority of the person's DSH.
2. **Build the index** = `scripts/gen-harness-index` in llm-agents (Node, no
   dependencies beyond DSH's validator). It reads both sources and writes
   `catalog/index.json`: folders become git sources pinned to the merge
   commit with `path: catalog/harness-plugins/<name>`; title, description,
   icon and `engines.dsh` come from each `package.json` and `locale/`.
   Labels we declare: `reviewed` (every entry), `agent-os` (made here),
   `experimental`. Categories follow the Management UI groups. llm-agents CI
   runs the generator and `parseMarketIndex` on the result, and fails when
   the committed index is stale or invalid.
3. **Serve the index** to people's DSH from the server, not from GitHub:
   `catalogd` serves `<data>/catalog/repo/catalog/index.json` and its icons
   at `http://catalogd:8075/index.json` on every person's network (the
   `GET /index.json` row of the `catalogd` API). A relative icon in the index
   then resolves on the same origin, as the format allows.
4. **Switch it on for everyone**: when the catalog is mounted, the
   entrypoint passes `docker/platform/discover.patch.yml` as a `--patch`
   overlay (the same kind of overlay as the model route). That file inserts
   the custom plugin indexes rows (`plugin-market` and `ui-plugin-market`)
   and sets `plugin-market` `indexes: [http://catalogd:8075/index.json]`.
   An overlay sits above the profile, so DSH refuses a Discover change to
   that list with `Configuration for "plugin-market" is overridden by a
   home patch or command-line overlay`. Discover shows **Could not save the
   index sources.** and keeps the catalog URL (open question 6).

   ![Discover listing the catalog index](img/discover-catalog-index.png)

   ![Discover entry for the catalog harness plugin](img/discover-catalog-entry.png)

   ![Discover refuses a second index URL](img/discover-index-add-refused.png)
5. **Install** stays DSH's own flow: Discover → entry → Install, or ask the
   agent. The overlay also sets `plugin-manager` `fallbackRegistries: []`,
   so an npm install never falls back to a mirror we did not choose, and
   `detailNpmFileSources` on `plugin-market` and `plugin-manager` to
   `jsdelivr` and `unpkg` (npm's public file CDNs; `npmmirror` is omitted).
   Git sources are fetched from GitHub by pnpm in the person's container;
   when the sandbox egress allow-list (sandboxes spec, layer D) arrives, it
   admits `github.com`, `codeload.github.com` and `registry.npmjs.org` for
   this.
6. **Search** is DSH's Discover tab and the `plugin_market` tool, unchanged.
   Our Catalog page links to it for harness plugins and shows plugins
   (bundles) and skills itself.
7. **Publish from Creator mode** (later): a person who made a harness plugin
   asks the agent to share it; the agent copies the bundle folder into an
   llm-agents branch and opens the pull request. Needs a GitHub credential
   in the person's DSH, so it waits for the secrets design (sandboxes spec,
   layer C).

```text
 author ──PR──► llm-agents  catalog/harness-plugins/<name>/  (or harness-plugins.json)
                    │ CI: gen-harness-index + parseMarketIndex
                    ▼
               catalog/index.json  ──deploy──►  <data>/catalog/repo/...
                                                    │ catalogd: /index.json
                                                    ▼
 person's DSH: Plugins → Discover (search) → Install ─► pnpm (git pinned commit / npm exact)
                                                    ─► person's profile (harness plugin layer)
```

## Workspaces as projects

### What a workspace is

A workspace is a folder under the person's `/workspace`, recorded in DSH's
workspace registry (`storages/workspace.json`), with an optional manifest.
DSH already groups every session by the workspace it ran in, so "threads in a
workspace" needs nothing new.

### Workspace manifest (`<ws>/.agent-os/workspace.yaml`)

```yaml
version: 1
title: Household taxes 2026
icon: icons/taxes.png        # path in the workspace, a catalog icon (catalog:taxes), or an emoji
color: '#2f6f4f'
model: ollama/qwen3:8b       # optional default for threads here
inherit: person              # person (default) | none (start clean)
skills:
  allow: [spec-writer]       # catalog or person skills to add here
  deny: []
plugins:
  allow: [household-paperwork]   # catalog plugins (bundles) for this workspace
harness_plugins:
  - name: '@deepseek-ai/dsh-skill-office'
mcp:
  allow: [memory]
specialists:
  default: tax-assistant     # what a new thread here starts as
  items:
    - specialist.tax-assistant.yaml   # files in .agent-os/
    - catalog:researcher               # a catalog starter specialist
```

The manifest lives in the workspace, so it is versioned with the project when
the workspace is a git repo. A missing manifest means "inherit everything from
the person, default specialist = the person's default".

### Icons

DSH's workspace record has a title but no icon. The icon is the manifest's
`icon`, shown:

1. On the gate pages (`/m/workspaces`, the conversation list) from the
   first slice, by the gate reading the manifest through `userd`.
2. Inside DSH's sidebar after a small UI patch in `docker/dsh/patches/` that
   reads it through a tiny host route, the same way PR 90 brands the app
   (W4). Until that patch is applied the sidebar shows DSH's default folder
   look.

Icons are served with `Content-Type` checked (PNG, JPEG, WebP, SVG sanitized
to no scripts), at most 256 KB, from the person's own files only.

### W1 implementation (2026-12-19)

W1 is one releasable slice. It does not render specialists (W3), switch
workspace skills or plugins (W2), or put workspace icons in DSH's sidebar
(W4).

- **Schema:** `schemas/workspace.schema.json`. Unknown fields and `!!js`
  tags are rejected. `userd` and the gate parse the same restricted YAML
  (maps, lists, scalars, comments) with no extra Node dependency.
- **New people:** `userd` creates `/workspace/home`, seeds DSH's registry
  with that path, and writes `.agent-os/workspace.yaml`. Existing people
  whose registry still points at `/workspace` keep that root workspace.
- **List:** `POST /workspaces/list {email}` on `userd` (email in the body,
  like `/conversations`) returns `{id, workspaces: [{id, title, icon,
  threads, default_specialist, path, error?}]}`. Listing never starts a
  container. `GET /m/workspaces` is the HTML page, or that JSON when the
  client does not ask for HTML.
- **Create:** `POST /workspaces {email, title, icon?}` makes
  `/workspace/<slug>`, the registry row, and the manifest. The gate form
  posts to `/m/workspaces`.
- **Edit:** `POST /workspaces/update {email, id, title, icon, color}` writes
  title, icon and color. Skills, plugins, tools and the default specialist
  stay on the page as read-only until W2 and W3.
- **Icons:** `GET /m/workspaces/icon?id=<workspace id>` serves a file icon
  after the Access check. Emoji icons are text on the page. A catalog icon
  `catalog:<name>` is read from `<catalog>/repo/catalog/icons/<name>`
  (png, jpg, jpeg, webp, svg). Path icons stay inside that workspace.
- **Invalid manifest:** the workspace still lists; the page shows
  "settings file has an error" and the field path; title and icon fall
  back to the registry and the folder name.
- **Conversation list:** `/m/conversations` groups threads by the
  workspace whose path is the longest prefix of the thread `cwd`, and
  shows that workspace's icon. Specialist names and sub-agent nesting
  stay W3 and W4.
- **Sidebar:** `docker/dsh/patches/0003-agent-cloud-menu.patch` adds one
  **Agent Cloud** entry that frames `/m/?embed=1`. The Skills, MCP &
  plugins entry from W2 stays.

  ![Manage index with Workspaces](img/w1-manage-index.png)

  ![Workspaces page with icons, thread counts, and an invalid manifest](img/w1-workspaces.png)

  ![Create workspace form](img/w1-workspaces-create.png)

  ![Conversation list grouped by workspace](img/w1-conversations-grouped.png)

  ![DSH sidebar with the Agent Cloud entry and the new workspaces](img/w1-dsh-sidebar.png)

  ![Agent Cloud sidebar entry framing /m/?embed=1](img/w1-dsh-agent-cloud-menu.png)

### W2 implementation: workspace skills and plugins (2026-12-19)

Catalog W2 (`/m/catalog`, `catalogd`, unpacker, `.catalog-skills`) is
already on `main`. This slice is the workspace half of W2, now that W1
folders exist. It does not render specialists (W3), hide an inherited
skill inside DSH (W3 `skills.allow` / deny on the preset), or load
workspace plugin MCP servers, hooks and agents (those rows need the W3
preset renderer). Tools (`mcp:`) stay read-only on the page until W3.

- **Folders:** creating a workspace, and seeding Home, also creates
  `<ws>/.dsh/skills/`. DSH already reads that folder as the project skill
  root (rank 100).
- **List:** `POST /workspaces/list` adds, for each workspace,
  `workspace_skills` (name and description from `.dsh/skills`),
  `inherited_skills` (person `<home>/skills` and enabled catalog links in
  `<home>/.catalog-skills`), `catalog_plugins` (folders under
  `<catalog>/plugins` with a Claude or Codex plugin manifest), and the
  manifest `skills` / `plugins` maps. Listing still never starts a
  container.
- **Workspace skill:** `POST /workspaces/skill {email, id, name,
  description, body, action}` with `action` `save` or `remove`. `save`
  writes `<ws>/.dsh/skills/<name>/SKILL.md` (`name` kebab-case, equal to
  the folder, at most 64 KiB). `remove` deletes that folder. Names that
  are not kebab-case, paths that escape the workspace, and writes through
  a symlink are refused.
- **Override (AC-3):** `action: override` copies an inherited skill of
  that name into `.dsh/skills`. The copy wins in threads of that
  workspace and not in other workspaces, because DSH ranks project skills
  above person (400) and catalog (600). The catalog and person copies stay
  unchanged.
- **Plugins:** `POST /workspaces/plugin {email, id, plugin, on}`. On adds
  the kebab-case name to `plugins.allow` and copies that plugin's valid
  skills into `.dsh/skills`, without overwriting a workspace skill that
  is already there. Off removes the name from `plugins.allow` and deletes
  skill folders this slice copied for that plugin, unless the person later
  saved that skill as a workspace skill. `plugins.deny` is accepted in the
  manifest. Plugin MCP, hooks and agents are recorded in the allow list
  and applied when W3 renders presets.
- **Page:** `/m/workspaces` shows, on each card, the workspace skills
  with add/save/remove, inherited skills with Override, and catalog
  plugins with Turn on / Turn off. Forms stay same-origin. Skill and
  plugin text is HTML-escaped. The default specialist stays read-only.
- **Apply on start:** before a person's container starts, `userd`
  re-applies each workspace's `plugins.allow` so a catalog update reaches
  `.dsh/skills`.
- **Invalid skill or plugin name:** the write is refused; the previous
  files stay.

  ![Manage index linking to workspaces](img/w2-manage-index.png)

  ![Workspaces page with skills, an override, and a plugin turned on](img/w2-workspaces.png)

  ![Household taxes workspace card with tax-notes, spec-writer override, and household-paperwork on](img/w2-workspaces-taxes.png)

  ![Conversation list grouped by workspace](img/w2-conversations.png)

### W3 implementation: specialists (2026-12-19)

W3 is one releasable slice. It adds the specialist schema, the Specialists
page, preset rendering, and the workspace default specialist (AC-5, AC-9).
It also finishes the W2 leftovers that need the preset renderer: inherited
skill hide (`skills.allow` / `deny` on the preset), workspace plugin MCP
servers, hooks and agents, and workspace `mcp:` tools.

W4 owns delegation limits, nested sub-agent rows in the conversation
list, specialist names on that list, the preset picker filtered by
workspace, and workspace icons in DSH's sidebar.

- **Schema:** `schemas/specialist.schema.json`. A specialist file is
  `specialist.<name>.yaml` in `<home>/specialists/`, `<ws>/.agent-os/`, or
  the catalog (`<catalog>/repo/catalog/specialists/`). Unknown fields and
  `!!js` tags are rejected. `name` is kebab-case and matches the file.
  The restricted YAML reader accepts `|` block scalars so `persona:` can
  be a multi-line string.
- **List:** `POST /specialists/list {email}` on `userd` returns
  `{id, specialists: [{name, title, description, layer, workspace_id?,
  path, error?}]}`. Listing never starts a container. `GET /m/specialists`
  is the HTML page, or that JSON when the client does not ask for HTML.
- **Create and edit:** `POST /specialists {email, name, title, description,
  persona, model, icon, skills_allow, skills_deny, mcp_allow, plugins_allow,
  delegates_to, workspace_id?, action}` with `action` `save` or `remove`.
  Person specialists write `<home>/specialists/specialist.<name>.yaml`.
  A `workspace_id` writes `<ws>/.agent-os/specialist.<name>.yaml` and
  appends that file to the workspace manifest `specialists.items`. Catalog
  starters are read-only on the page; a person copies one by saving a
  person or workspace specialist of the same fields.
- **Workspace default and tools:** `POST /workspaces/update` also accepts
  `default_specialist` and `mcp_allow`. `/m/workspaces` edits both. An
  empty default means the person default. A non-empty default must resolve to
  a valid specialist in that workspace, including a catalog specialist
  referenced by its manifest. Invalid selections do not change the workspace.
- **Render:** before a person's container starts, and after each
  specialist or workspace write, `userd` writes
  `<home>/agent-os-specialists.patch.yml`. The entrypoint passes that file
  as `--patch` when it exists and is non-empty. A failed render keeps the
  previous patch. The patch never contains `!!js`.
- **Preset id:** `ws-<workspace slug>--<specialist>` for a workspace
  specialist or a catalog starter listed on that workspace, and
  `me--<specialist>` for a person specialist. Titles are
  `<title> (<workspace title>)` so the unfiltered picker still names the
  workspace (W4 filters the list).
- **Preset body:** each specialist preset mounts the same Linux web tools
  as DSH Standard (bash, filesystem, jobs, goals, compaction, ask-user,
  todo, web), plus `dsh-persona` with the specialist persona,
  `skill-filesystem`, and `tool-skill`. The web profile disables the host
  `skill-filesystem` and `tool-skill` rows, so a specialist that omitted
  them would see no skills. `skills.allow` (empty means every skill the
  workspace offers) and `skills.deny` become `tool-skill.excludedSkills`.
  Deny wins. Workspace `skills.allow` / `deny` apply first; the specialist
  list narrows further. `inherit: none` hides person and catalog skills
  that the workspace did not copy into `.dsh/skills`.
- **Tools and plugins:** `mcp.allow` on the specialist, then the
  workspace, loads `catalog/mcp/<name>.json` (or the copy under
  `<catalog>/repo/catalog/mcp/`) as `dsh-mcp-client` rows in that preset.
  Workspace `plugins.allow` adds that plugin's `.mcp.json` servers,
  `hooks/hooks.json`, and `agents/*.md` presets. Plugin MCP and hooks sit
  on the specialist preset so they apply in that workspace's threads.
- **Delegation field:** `delegates_to` is stored and rendered as
  `tool-subagent.allowedAgentPresets` for those specialists' preset ids.
  Depth, concurrency, and conversation nesting are W4 (AC-6, AC-7).
- **Default for a new thread (AC-5):** DSH's preset registry has one
  process-wide `default`. When Home (or the person's only workspace) sets
  `specialists.default: X`, the rendered patch sets
  `agent-preset-registry` `default` to `ws-<slug>--X`. Other workspaces
  keep their default on the manifest; the person picks
  `<title> (<workspace>)` in DSH's picker before the first message. W4
  filters that picker by the current workspace. A thread created as that
  preset runs with X's persona, skills and tools only.
- **Invalid specialist file:** the file is skipped; the Specialists page
  shows "settings file has an error" and the field path; the previous
  rendered patch stays if the whole render fails.
- If the configured default is missing, invalid, or absent from the rendered
  presets, omit the registry override so DSH uses its existing default.
- **Apply on start:** a specialist or default change applies the next
  time that person's container starts, the same way W2 skill switches do.
  A running thread keeps the composition it started with.

  ![Manage index linking to specialists](img/w3-manage-index.png)

  ![Specialists page with a person tax-assistant](img/w3-specialists.png)

  ![Create specialist form](img/w3-specialists-create.png)

  ![Workspaces page with default specialist and tools](img/w3-workspaces.png)

  ![Conversation list nav linking to specialists](img/w3-conversations.png)

### W4 implementation: delegation, list nesting, picker and sidebar icons (2026-12-19)

W4 is one releasable slice. It finishes AC-6 and AC-7 and the two DSH UI
gaps left after W3. W6 still owns layered memory (AC-10).

- **Delegation (AC-6):** a specialist with `delegates_to` still gets
  `tool-subagent` with `allowedAgentPresets` set to those specialists'
  preset ids. The rendered row also sets `maxDepth: 2`. The specialists
  patch sets the host `subagent` row to `maxDepth: 2` and
  `maxActiveSubagents: 3`. A child whose specialist lists no
  `delegates_to` has no `subagent` tool, so it cannot delegate again. A
  start past depth 2 or past 3 running children in that thread returns an
  error to the parent. Children run in the same container with the
  person's model-proxy token, so `model-proxy` already counts their
  tokens with the person's usage.
- **Conversation list (AC-7):** `POST /conversations` keeps parent
  threads as today and adds `specialist` (the specialist title, or the
  preset id when the title is unknown), `preset`, `origin`,
  `parent_id`, and `children` (sub-agent rows nested under their parent).
  The log reader in `sessions.mjs` still skips sub-agent logs for thread
  counts. A second reader in `delegation.mjs` lists those logs and nests
  them. `/m/conversations` shows the specialist name and nests each
  sub-agent under its parent: the child is the next row, indented, with a
  tree mark. The page count is parent conversations, so a nested child
  does not add to that number. An orphan sub-agent whose parent log is
  missing stays on the list as its own row, marked as a sub-agent.
  Listing still never starts a container. The page escapes every name.
- **Preset picker:** `docker/dsh/patches/0004-agent-cloud-w4.patch`
  filters DSH's preset menu by the current workspace. Built-in presets
  (`standard`, `cordis`, and the rest that are not `ws-` or `me--`) stay.
  Person presets `me--<name>` stay in every workspace. A workspace
  preset `ws-<slug>--…` appears only when the current session `cwd` is
  that workspace. Titles still carry the workspace name.
- **Sidebar icons:** the same patch adds host routes on the person's DSH:
  `GET /agent-os/workspaces` (id, path, icon, icon kind) and
  `GET /agent-os/workspace-icon?id=` (file bytes). The sidebar workspace
  row shows that icon in place of DSH's folder glyph. Emoji icons are
  text. File and catalog icons use the same type, size, path and SVG
  rules as `/m/workspaces/icon`. The routes read only that person's
  home and workspace folders.

  ![Manage index](img/w4-manage-index.png)

  ![Conversation list with specialist names and a nested sub-agent](img/w4-conversations.png)

### W6 implementation: agent-os-memory and layered memory (2026-12-19)

W6 is one releasable slice. It adds the `agent-os-memory` MCP server and
the person / workspace / thread memory layers (AC-10). It does not add a
new management page. People still turn the tool on by listing `memory`
in a workspace or specialist Tools field.

- **Server:** `docker/platform/agent-os-memory.mjs` is a stdio MCP server
  with no extra packages. The DSH image installs it as
  `/usr/local/bin/agent-os-memory`. Tools: `memory_read`, `memory_write`,
  `memory_search`. Notes are Markdown files named `<kebab-case>.md`, at
  most 64 KiB. Names that are not kebab-case, paths that escape the
  layer folder, and writes through a symlink are refused.
- **Layers:**
  - `person` reads and writes `<home>/memory/`. `--home` defaults to
    `DSH_HOME` (`/data/dsh-home` in the container).
  - `workspace` reads and writes `<ws>/.agent-os/memory/` for the
    workspace path the specialist step bound. The model cannot pass a
    different workspace path.
  - `thread` is not a folder. `memory_write` returns the note so it stays
    in that thread's session log. `memory_read` and `memory_search` with
    scope `thread` tell the model those notes are already in this
    conversation.
- **Bind the workspace (AC-10):** when the renderer loads the `memory`
  tool it appends `--home /data/dsh-home` and, for a workspace
  specialist, `--workspace` set to that workspace's container path
  (`/workspace/<slug>`). A person specialist (`me--…`) gets
  `--workspace-from-cwd` instead, because the same preset can run in
  more than one workspace. The server then takes the workspace from the
  process working directory only when that directory is `/workspace` or
  a folder under `/workspace`. A workspace write with no bound workspace
  is refused. A write never lands in another workspace's
  `.agent-os/memory/`.
- **Catalog definition:** `catalog/mcp/memory.json` in llm-agents is the
  long-term catalog entry (`command: agent-os-memory`). Until that file
  is in the fetched catalog, the renderer uses the built-in definition
  in `docker/platform/memory.mcp.json`. `/m/workspaces` lists `memory`
  among catalog tools even when the catalog folder has no MCP files.
- **Folders:** creating a person makes `<home>/memory/`. Creating a
  workspace, and seeding Home, makes `<ws>/.agent-os/memory/`.
- **Read and search:** omitting `scope` on read or search looks at
  person and workspace notes. Writes require `scope` `person`,
  `workspace`, or `thread`.
- **Pages:** `/m/workspaces` and `/m/specialists` say that `memory` is
  the layered memory tool. Catalog, conversations, and the manage index
  stay as they were.

  ![Manage index](img/w6-manage-index.png)

  ![Workspaces page naming the memory tool](img/w6-workspaces.png)

  ![Specialists page naming the memory tool](img/w6-specialists.png)

## Specialists (one per thread)

### What a specialist is

A specialist file (`specialist.<name>.yaml`, in the person's
`~/.dsh/specialists/`, a workspace's `.agent-os/`, or the catalog):

```yaml
version: 1
name: tax-assistant
title: Tax assistant
icon: catalog:calculator
description: Prepares and checks household tax paperwork.
persona: |
  You are a careful tax assistant for a household. Cite the form and line
  for every number.
model: deepseek/deepseek-chat
skills:
  allow: [pdf, xlsx]          # narrows what the workspace offers; empty = all
mcp:
  allow: [memory]
delegates_to: [researcher]    # specialists this one may hand work to
```

### How a specialist becomes a DSH preset

`userd` renders a Cordis patch for the person (the same `--patch` mechanism
the entrypoint uses today for the model route):

```yaml
- id: preset-ws-taxes--tax-assistant
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: ws-taxes--tax-assistant
    name: Tax assistant (Household taxes 2026)
    plugins:
      - name: '@deepseek-ai/dsh-persona'
        config: { prefix: "You are a careful tax assistant ..." }
      - name: '@deepseek-ai/dsh-mcp-client'
        config: { serverName: memory, transport: stdio, command: agent-os-memory, ... }
      - name: '@deepseek-ai/dsh-tool-subagent'
        config: { provider: spawn, allowedAgentPresets: [ws-taxes--researcher], maxDepth: 2 }
```

- Preset id: `ws-<workspace slug>--<specialist>`, or `me--<specialist>` for
  the person's own. Ids stay stable when titles change.
- When it renders: at container start, and when a manifest or specialist file
  changes (`userd` watches the person's folders, re-renders, and asks DSH to
  reload its profile; DSH applies preset edits to newly created agents, so a
  running thread keeps its composition).
- A new thread in a workspace starts with that workspace's `default`
  specialist. The person can switch in DSH's preset picker before the first
  message, as with Standard and Creator today.

Two gaps in DSH's picker today, each closed by a later slice:

| Gap | First answer | Later |
|---|---|---|
| The picker lists every preset of the person, not only the current workspace's | Titles carry the workspace name in brackets | A UI patch filters by the current workspace (slice W4, implemented) |
| No per-thread "attach one more skill" | Type `/skill-name` in the thread; the load is recorded in the session log and stays in context for that thread | A thread-level skill pin, if `/name` proves not enough |

### Delegation and reporting back

- A specialist with `delegates_to` gets DSH's `subagent` tool with
  `allowedAgentPresets` set to those specialists' preset ids. It cannot start
  any other preset.
- The child runs in the same container, in the same workspace folder, with
  the child specialist's skills and tools. Its final answer is returned to the
  parent as the tool result, which is "reporting back". DSH keeps the child as
  a continuable sub-session, so the parent can send follow-ups.
- The child's log is a sub-session (`origin: subagent`). The conversation list
  shows it nested under its parent thread instead of hiding it (today it is
  skipped).
- Heavy work (builds, untrusted code) still goes through the sandbox farm
  (sandboxes spec), not through a sub-agent alone.
- Limits: depth 2 (a child cannot delegate again unless its own specialist
  lists `delegates_to`), at most 3 running children per thread, and the
  person's token counting in `model-proxy` includes children.

## Memory as a layered tool

DSH has no built-in memory service; it reaches memory through MCP (DSH ships
reference examples in `apps/cli/config/examples/mcp-memory/`). We add one
small MCP server, `agent-os-memory`, shipped in the DSH image, which exposes
`memory_read`, `memory_write`, `memory_search` over plain Markdown files:

| Scope | Folder | Who sees it |
|---|---|---|
| `person` | `<home>/memory/` | Every thread of that person |
| `workspace` | `<ws>/.agent-os/memory/` | Threads in that workspace |
| `thread` | Not a folder: the session log itself | That thread |

The specialist step passes the current workspace path as an argument, so a
thread can never write into another workspace's memory. W6 implements that
server, the bound workspace path, and AC-10. Other tools that need
the same layering (for example a notes or tasks tool) follow this pattern: an
MCP server in the image, a definition in the catalog, scoped folders per
person and per workspace.

## Management UI

People manage all of this in the browser, not in files. The files above are
what the pages write. Where DSH already has a page, we use it and fill it
with our data. We add our own pages only where DSH has nothing.

| Task | Page | Who builds it |
|---|---|---|
| Switch plugins (bundles) on or off for yourself or a workspace | **Agent Cloud → Catalog** and the workspace page | Us (W2) |
| Browse and install harness plugins | DSH's **Plugins** page (DSH's name for harness plugins), **Discover** tab, reading the catalog's market index | DSH (we turn on the `plugin-market` bundle and set the index URL) |
| Switch catalog skills and tools on or off for yourself | **Agent Cloud → Catalog** (`/m/catalog`) | Us (W2) |
| See, create and edit workspaces: title, icon, default specialist, skills, tools | **Agent Cloud → Workspaces** (`/m/workspaces`), plus the icon in DSH's sidebar | Us (W1); sidebar icon by a small DSH UI patch (W4) |
| Create and edit specialists: persona, model, skills, tools, who it delegates to | **Agent Cloud → Specialists** (`/m/specialists`), a form that writes `specialist.<name>.yaml` | Us (W3) |
| Pick the specialist for a new thread | DSH's preset picker (new chat) | DSH; filtered by workspace in W4 |
| Accept new catalog content (admin) | A pull request to `llm-agents`, or register an external repo source, browse its plugins, unpack a pinned commit, and review update notifications on **Agent Cloud → Catalog** (`/m/catalog`) | GitHub; us (W2) |
| Publish and maintain team skill sets / plugins (team maintainer) | Either a PR to `llm-agents` or to a git repo an admin has registered as a source, or the Team Publishing panel on **Agent Cloud → Catalog** (`/m/catalog`). Maintainers do not register repo sources in W2 | GitHub; us (W2) |

Our pages are plain server-rendered HTML in the gate, like the conversation
list (no new frontend stack). Agent Cloud gets one menu entry in DSH's
sidebar that opens them (the "link from inside Agent Cloud" item of the
conversation list spec), added with the W1 patch.

**Where they live: `/m/` (user decision 2026-12-19).** Every management
page we build sits under `/m/`, separate from DSH's own UI and from
`/__gate/`, which keeps only the gate's internal routes (`/__gate/health`).
`/m/` is an index that links each page: `/m/conversations`,
`/m/workspaces`, `/m/catalog`, and `/m/specialists`. The gate
answers every `/m` path itself and never passes one to DSH (DSH has no
route under `/m`; an unknown `/m/...` path is a 404 from the gate). The
pages exist only in per-person mode; without `userd` the gate answers
`/m/...` with 404 instead of DSH. The old addresses
`/__gate/conversations` and `/__gate/catalog` answer 308 to their `/m/`
pages, keeping the query, so saved links keep working.

Future direction (user, 2026-12-19, not scheduled): each `/m/` page may be
wrapped as its own harness plugin that adds its menu item to Agent Cloud
(and to other web apps that host such plugins), installed as a
sub-component instead of living in the brand patch. Until then the one
sidebar entry below is a patch to `ui-brand-official`, and the pages stay
in the gate.

Why DSH's Plugins page looks empty today: it lists only the harness plugins of the
person's own DSH profile, and its **Discover** tab needs the optional
`plugin-market` bundle with at least one index URL. Shipped profiles leave
that bundle off and DSH has no public index, so there is nothing to discover
until the W5 overlay points it at our catalog.

## How sessions are organized in Docker

One container per person (`dsh-<id>`, from [One DSH per person](dsh-per-user.md)).
Inside it:

```text
host: ~/agent-os-data/
  catalog/                                  ─► /opt/agent-os/catalog   (read-only, all people)
  users/<id>/home/                          ─► /data/dsh-home          (DSH_HOME)
      profile, *.patch.yml                     harness plugins and settings of this person
      skills/                                  person's own skills (rank 400)
      .catalog-skills/                         links to enabled catalog skills (bundled root, rank 600)
      specialists/specialist.<name>.yaml       person's own specialists
      memory/                                  person-wide memory
      AGENTS.md                                person-wide instructions
      storages/workspace.json                  DSH workspace registry: id, path, title, session order
      sessions/<project>/<session>/session.vN.jsonl[.zstd]
                                               one folder per thread; sub-agents are sessions too
  users/<id>/workspace/                     ─► /workspace
      <workspace-slug>/                        one folder per workspace (project), often a git repo
          AGENTS.md                            workspace instructions
          .agent-os/workspace.yaml             icon, inheritance, specialists, tools
          .agent-os/specialist.<name>.yaml
          .agent-os/memory/
          .dsh/skills/                         workspace skills (rank 100)
```

- **Workspace (project)** = a folder under `/workspace` plus its record in
  `storages/workspace.json`.
- **Thread (specialist)** = a DSH session. Its header holds its working
  folder (which workspace it belongs to), and DSH records the agent preset it
  was created with (which specialist it is; W3 confirms the exact log event
  the list reads). That is enough for the conversation list to group threads by
  workspace and show each thread's specialist, without a database.
- **Sub-agent** = a DSH session with `origin: subagent` and a link to its
  parent session.
- First visit: `userd` creates one workspace, `/workspace/home` (today it is
  `/workspace` itself; slice W1 moves new people to a sub-folder so more
  workspaces can sit beside it and keeps existing people's root workspace as
  is).

## Interfaces summary

| Interface | Owner | Slice |
|---|---|---|
| Server catalog folder, `fetch-catalog.sh`, mount in `userd` | deploy and `userd` | W0 |
| llm-agents `catalog/` layout, `catalog.json`, `index.json` | llm-agents | W2, W5 |
| `catalogd` HTTP API | `catalogd` (Rust) in llm-agents; [spec](https://github.com/jolearningusa/llm-agents/blob/main/docs/specs/catalogd.md) | W2 |
| `GET /m/workspaces` (HTML or JSON: id, title, icon, threads, default specialist) | gate + `userd` | W1 |
| `POST /workspaces {email, title, icon?}` on `userd` (makes the folder, registry row and manifest) | `userd` | W1 |
| `.agent-os/workspace.yaml`, `specialist.<name>.yaml` (JSON Schema in `schemas/`) | this spec | W1, W3 |
| Rendered presets patch `/data/dsh-home/agent-os-specialists.patch.yml` | `userd` | W3, W4 |
| `POST /conversations` rows with specialist, preset, nested `children` | `userd` + gate | W4 |
| DSH host `GET /agent-os/workspaces` and `GET /agent-os/workspace-icon` | DSH UI patch | W4 |
| `agent-os-memory` MCP server | DSH image | W6 |

## Boundaries: security, privacy, data

- Only `fetch-catalog.sh` (on deploy) and `catalogd` (for admin-configured git
  repo sources) contact upstream git remotes. People's DSH containers never
  fetch from git or the internet themselves; they see only the read-only
  catalog mount.
- Every catalog entry—whether from `llm-agents`, an admin-configured external
  repo source, or `catalogd`-managed team publishing—is pinned to an exact
  commit SHA or immutable revision and validated by `unpack_plugins.py`
  (manifest check, path-safety / no-symlink-escape, plain YAML with no `!!js`
  tags).
- A harness plugin, and a plugin's hook commands or MCP server definitions,
  run with the full authority of the person's container, so explicit review
  and approval is the security boundary:
  - External repo sources require explicit admin install/upgrade at a pinned
    commit; `catalogd` notifies on upstream updates but never auto-upgrades.
  - `catalogd`-managed team publishing (Path B) is skill-only by default; any
    revision adding hooks or `.mcp.json` is quarantined until a server admin
    approves it.
- The catalog is mounted read-only. A person can enable or disable entries
  for themselves only; `catalogd` takes the person id and team/admin roles
  from the gate, never from the request body.
- Source credentials (`auth_env`) and MCP definitions name environment
  variables, never secret values. Secrets for a tool are supplied at the
  sandbox edge (sandboxes spec, layer C).
- Manifests and specialist files are data. The renderer accepts only the
  documented fields, validates them against the JSON Schema, and never
  evaluates `!!js` tags from them (Cordis YAML allows `!!js`; the renderer
  writes plain values only).
- A workspace's memory and skills are read only by threads whose working
  folder is inside that workspace.
- Logs stay content-free: ids, names of catalog entries, commit SHAs, status
  and timings.

## Failure modes

| Failure | Behavior |
|---|---|
| Invalid manifest or specialist file | The workspace falls back to the person's defaults; the gate's workspace page shows "settings file has an error" with the field path; DSH keeps working |
| Catalog entry removed while a person has it enabled | Its link disappears; threads already running keep what they loaded; the catalog page shows it as withdrawn |
| `catalogd` down | Containers keep the mounted catalog; the market index, source sync/browse, team publishing and enable/disable calls fail with a "catalog unavailable" message |
| External source fetch fails (network/auth error) | Existing unpacked plugins stay intact; `catalogd` records the fetch error on the source status and shows it on `/m/catalog` without disrupting running containers |
| Unpack or upgrade validation fails | Staging directory is discarded; the previously unpacked plugin and pin remain untouched; `/m/catalog` reports the validation error |
| Team Path B publish clashes with a git-backed (Path A) plugin name | `catalogd` rejects the publish with `409 Conflict` so self-service uploads cannot shadow reviewed git-backed entries |
| Preset render fails | The previous rendered patch stays; error in `userd` logs; new threads use the last good specialists |
| Sub-agent limit reached | The `subagent` tool returns an error to the parent specialist, which can wait or do the work itself |
| Two layers define the same skill name | Narrower wins (DSH rank); the catalog page marks the shadowed one |

## Acceptance criteria

- AC-1: A skill accepted into the catalog with `default_for: everyone`
  appears in every person's DSH skill list after their next container start,
  without an image rebuild.
- AC-2: A person enables an opt-in catalog skill on `/m/catalog`; only
  that person's DSH lists it.
- AC-3: A skill of the same name in a workspace's `.dsh/skills` wins over the
  person's and the catalog's copy in threads of that workspace, and not in
  other workspaces.
- AC-4: `/m/workspaces` lists each workspace with its icon and thread
  count; a new workspace made there appears in DSH's workspace list.
- AC-5: A new thread in a workspace with `specialists.default: X` starts as
  preset `ws-<slug>--X`, with X's persona, skills and tools only.
- AC-6: A specialist with `delegates_to: [Y]` can start Y as a sub-agent and
  receives Y's answer; it cannot start any other preset.
- AC-7: The conversation list groups threads by workspace, shows each
  thread's specialist, and nests sub-agent threads under their parent.
- AC-8: People's DSH containers never fetch from git or the internet
  themselves. External repo sources are registered only by an admin in
  `catalogd`, and no plugin from an external source (or an `llm-agents` PR)
  changes the server's unpacked catalog until either the `llm-agents` PR
  merges or an admin explicitly installs/upgrades a pinned commit through
  `catalogd`.
- AC-9: A manifest with an unknown field or a `!!js` tag is rejected with a
  clear error and does not change the rendered presets.
- AC-10: `memory_write` with scope `workspace` writes only inside the
  thread's own workspace.
- AC-11: A person can do every task in the Management UI table in the
  browser, with no file editing; each page has screenshots in its slice's PR.
- AC-12: An admin can register an external plugin repo source, browse its
  available plugins on `/m/catalog`, and unpack a selected plugin at a
  pinned commit onto the server; plugins with hooks or `.mcp.json` require
  explicit confirmation of their commands/definitions before activation.
- AC-13: When an upstream commit updates an installed plugin's path on its
  tracked ref, `catalogd` surfaces an in-app update notification on
  `/m/catalog` (showing installed vs available SHA and whether hooks/MCP
  changed) and does not send Slack, email, or any other push. It does not
  auto-upgrade; an explicit admin upgrade updates the pin and supports
  rollback to the prior commit.
- AC-14: A team maintainer can publish and maintain a team-scoped skill/plugin
  either via git (Path A: a PR to `llm-agents` or to a repo source a server
  admin has registered) or via `catalogd` (Path B: immutable versioned
  revisions on `/m/catalog`). The maintainer cannot register a repo
  source in W2. Only members of that team can see/enable the plugin, Path B
  rejects executable hooks/MCP without admin approval, and Path A takes
  precedence on name clash.
- AC-15: A harness plugin merged into llm-agents `catalog/harness-plugins/`
  appears in every person's Plugins → Discover tab after the next deploy,
  installs from its pinned commit, and works; screenshots in the PR.
- AC-16: llm-agents CI fails when `catalog/index.json` is stale or fails
  DSH's `parseMarketIndex`; people cannot add another index URL in Discover.
- AC-17: When the catalog checkout contains `@jolearningusa/dsh-catalog`, the
  person's web profile lists that bundle, the DSH process environment does
  not contain `CATALOGD_TOKEN`, and search/inspect through the loopback
  forwarder reach `catalogd` with role `user`. After C1b, `toggle_skill`
  and `request_install` use the forwarded enable, disable, and request
  routes. Admin paths are not forwarded. After C3, the forwarder sets
  team membership from `AGENT_OS_TEAMS` and still refuses `/teams/...`.

## Verification

```sh
# In agent-os:
node --test docker/platform/specialists.test.mjs    # AC-5, AC-6, AC-9 render tests
node --test docker/platform/conversations.test.mjs  # AC-7 grouping, specialist names, nesting
node --test docker/platform/delegation.test.mjs     # AC-6 limits and AC-7 nesting reader
node --test docker/platform/workspaces.test.mjs     # AC-3, AC-4, W1 grouping, icons, W2 skills and plugins
node --test docker/platform/dsh-catalog.test.mjs   # AC-17 profile load and forwarder
node --test docker/platform/memory.test.mjs        # AC-10 layered memory
python3 -m unittest tests.test_dsh_docker.DshDiscoverOverlayTest  # W5 overlay
make check                                              # runs the platform Node tests too

# In llm-agents (its catalogd CI runs the same; see its AGENTS.md):
cd catalogd && cargo test --locked                  # AC-2, AC-8, AC-12..AC-14 with fake git sources

# Staging (Tailscale) after each slice merges: screenshots of /m/catalog,
# /m/workspaces and DSH's preset picker; AC-3 and AC-6 by a real chat on qwen3:8b.
```

## Rollout

Each slice is one PR to `main`, deployed to staging by the existing workflow
before the live site. The `llm-agents` pin that contains
`@jolearningusa/dsh-catalog` also loads that bundle into the web profile
(AC-17). The `catalogd` compose service and the first `/m/catalog` page
are on `main`. C3 team publishing, the admin catalog screens, and plugin-file
Path B publishing are on `main`. This change points
`DSH_BUNDLED_SKILL_DIR` at `.catalog-skills`.

| Slice | Delivers | Needs DSH patch |
|---|---|---|
| W0 | Every deploy fetches llm-agents into `<data>/catalog`; `userd` mounts it read-only. W2 then points `DSH_BUNDLED_SKILL_DIR` at `.catalog-skills` (AC-1, AC-2) | No |
| W1 | Workspaces as projects: manifest schema, Workspaces page (`/m/workspaces`) to list, create and edit workspaces, icons on gate pages, conversation list grouped by workspace (AC-4, part of AC-7); an Agent Cloud menu entry in DSH's sidebar | Small UI patch for the menu entry |
| W2 | Plugins (bundles): unpacker (`scripts/platform/unpack_plugins.py`) for skills, `.mcp.json`, hooks and agents; `scripts/platform/catalog_sync.py` (in `agent-os`, merged in PR #99); `catalogd` (service source, tests, and CI in `jolearningusa/llm-agents`, consumed via the `llm-agents` submodule pin and wired as an inline Docker service in `agent-os` later only if needed) + separate Catalog page (`/m/catalog` in `access-gate`): per-person on/off, commit in use, admin-configured external repo sources (browse, pinned unpack, update notifications, explicit upgrade/rollback), team skill/plugin publishing (git-backed Path A + `catalogd`-managed Path B), and `.catalog-skills` links (AC-2, AC-8, AC-12, AC-13, AC-14). After W1: workspace skills and plugins on `/m/workspaces`, `.dsh/skills` override (AC-3) | No |
| W3 | Specialists: schema, Specialists page (`/m/specialists`) to create and edit them, preset rendering, workspace default specialist, inherited-skill hide, workspace plugin MCP/hooks/agents (AC-5, AC-9) | No |
| W4 | Delegation limits, sub-agent nesting in the list (AC-6, AC-7); preset picker filtered by workspace and workspace icons in DSH's sidebar | UI patch (small, in `docker/dsh/patches/`) |
| W5 | Harness plugins: `catalog/harness-plugins/` and `harness-plugins.json` in llm-agents, `gen-harness-index` with CI validation, index served by `catalogd`, overlay that enables Discover with our index only and no fallback registries (AC-15, AC-16); local npm registry only if a non-git harness plugin is adopted | No |
| W6 | `agent-os-memory` MCP server and layered memory (AC-10) | No |

Rollback for every slice: revert the PR. The catalog folder, manifests and
specialist files stay on disk and are ignored by the older code; DSH falls
back to its built-in presets and skills.

## Open questions

1. Decided 2026-12-17: the catalog is the llm-agents repo, with non-skill
   entries in its `catalog/` sub-directory. If llm-agents is private, the
   server reads it with a read-only deploy key
   (`scripts/platform/setup-catalog.sh`).
2. Should a specialist be pinned to its thread for good, or may a person
   switch specialist mid-thread? Recommended: pinned. DSH keeps a live
   agent's composition stable for its cache, and a new specialist is a new
   thread (it can be started from the old one by delegation).
3. Team workspaces (M3): share a workspace by mounting the same folder into
   several people's containers (simple, but concurrent writes), or keep one
   owner and share read-only snapshots (recommended first, matches the
   sharing component of the sandboxes spec).
4. Decided 2026-12-16: external repo source registration is server-admin-only
   in W2. Team maintainers do not register sources. They still publish through
   `catalogd`, or by checking into `llm-agents` or another git repo an admin
   has registered as a source.
5. Decided 2026-12-16: plugin update notices stay in-app on `/m/catalog`
   in W2 (badge + `GET /updates`). W2 does not integrate Slack, email, or any
   other push channel.
6. Decided 2026-12-19: people may not add their own index URLs in Discover.
   The overlay fixes the list to `http://catalogd:8075/index.json`, so every
   harness plugin anyone installs from a market went through review. Discover
   reports a refused change as **Could not save the index sources.** A person
   can still install a spec by hand on the Plugins page, as DSH allows today.
7. Decided 2026-12-18: `catalogd` is written in Rust and lives in
   `jolearningusa/llm-agents` (`catalogd/`) with its own CI, not in
   `agent-os`. `agent-os` keeps llm-agents as a submodule and runs `catalogd`
   as a Docker service built from it later, only if needed. Its own open
   questions (a Rust port of the unpacker, a prebuilt image) are in the
   [`catalogd` spec](https://github.com/jolearningusa/llm-agents/blob/main/docs/specs/catalogd.md#open-questions).
