# Coding workspaces (an OpenCode-style coding environment on DSH)

Status: Draft (CW1, CW2 without clone, CW3 and the CW4 connector implemented; clone/GitHub picker still CW4; CW4a admin page not built) · Owner: agent (thread "Design coding environment like OpenCode") ·
Related: [Workspaces, specialists and the plugin catalog](dsh-workspaces-specialists.md),
[DSH sandboxes, shared sessions and the security manager](dsh-sandboxes-sharing-security.md),
[One DSH per person](dsh-per-user.md),
[Custom coding image](dsh-coding-image.md)

## Purpose

Give a person a workspace that is ready for coding the moment they open it: a
Git repository checked out, language servers and toolchains installed, the
right DSH coding bundles turned on, coding specialists (build, plan, review)
to pick from, and their models, MCP servers, skills, instructions and
policies applied, without editing any DSH config by hand.

The user asked (2026-12-19) how OpenCode sets up a person's environment, since
OpenCode can drive DeepSeek Harness (DSH), and whether we can copy that for a
coding-specific environment. This spec answers that and proposes how.

## How OpenCode sets up a person's environment

Read from source, not marketing pages: `sst/opencode` at `7668a91`
(docs under `services/site/src/docs/content/`) and
`anomalyco/opencode-console-cli` at `45aeb40` (MIT). opencode.ai is not
reachable from our cloud sandbox, so the repositories were read instead.

### OpenCode itself: layered config files

- Config `opencode.json(c)` merges from low to high precedence: global
  (`~/.config/opencode/`), every `opencode.json` and `.opencode/` from the
  project up to the filesystem root, then a system/managed directory (and
  macOS MDM `ai.opencode.managed`) that nobody below can override
  (`config.mdx`, "Locations").
- One file covers: model and providers, agents, permissions/policies, MCP
  servers, skills, commands, instructions (AGENTS.md and extra files),
  formatters, LSP, worktree directory, snapshots (`/undo`), plugins.
- Agents are Markdown files (`.opencode/agents/<name>.md`) with frontmatter
  for `mode` (primary or subagent), `model` and `permissions`; the body is
  the system prompt (`agents.mdx`). Built-in primaries are a full "build"
  agent and a read-only "plan" agent.
- Worktrees: Git by default, under a configurable directory; plugins can add
  other strategies (`config.mdx`, "Worktrees").

### OpenCode Console: one workspace, pushed into any harness

OpenCode Console is the hosted side. A Console **workspace** holds members,
models/providers, budgets, policies, MCP servers, skills and instructions.
`npx @opencode/console setup <harness>` connects another agent to it:
Claude Code, Codex, Hermes, OpenClaw, Pi, and **DeepSeek Harness**
(`console/harnesses/index.mdx`). That is the "OpenCode uses DSH" the user
saw. For DSH, setup (`src/deepseek-harness.ts`, `src/dsh-plugin.ts`):

1. **Writes one marked block into `~/.dsh/cordis.patch.yml`** (or
   `$DSH_HOME`), the patch layer every DSH profile applies (web, headless,
   ACP, SDK, desktop). The block sits between `# opencode-console:start` and
   `:end` markers, is rewritten on every sync, and `--remove` deletes it. Rows
   the person wrote themselves are never overwritten.
2. **Loads a Cordis plugin** (`opencode-console`) with its own credential
   realm, and makes `agent-loop` wait for it, so DSH runs no agent at all if
   the plugin fails to load.
3. **Models**: one `llm-pi-ai` provider route per workspace provider, with
   `apiKeyEnv: OPENCODE_CONSOLE_TOKEN`. The plugin answers that name from
   memory, so **no token is ever written to DSH's files**. It also sets
   `agent-default-model`.
4. **MCP servers**: one `@deepseek-ai/dsh-mcp-client` row per server whose
   `config` is a `!!js` expression that reads URL and headers from the
   plugin's service at start, again keeping tokens in memory only.
5. **Skills**: written into `<DSH_HOME>/skills/<slug>`, tracked in a manifest
   so later syncs update only changed ones and `--remove` deletes only its own.
6. **Instructions**: the workspace's instructions are added to the system
   prompt through `ctx.systemPrompt`.
7. **Policies**: `ctx.tools.guard` plus `tools/pre-execute` checks every tool
   call, `/skill` and model request. Each DSH tool maps to OpenCode's
   permission vocabulary: `bash` → `shell`; `write`/`edit`/`apply_patch` →
   `edit` on every file; `read`/`lsp` → `read`; `web_fetch` → `webfetch`;
   `subagent*` → `subagent` on the preset; `run_code`, `workflow`,
   `terminal_*` → an "opaque" shell check; paths outside the session folder
   need `external_directory`; MCP tools → `mcp.use` on the server plus
   `<server>_<tool>`. A call that can't be read is blocked, not allowed.
8. **Sync**: a background sync refreshes models, MCP, skills and policies
   from the workspace; it can wake an idle session with updates.

### What this means for us

The Console pattern is the same shape we already chose in
[Workspaces, specialists and the plugin catalog](dsh-workspaces-specialists.md):
a server-side source of truth (Console workspace ↔ our `catalogd` + `userd`)
rendered into DSH's own Cordis patch layer. We don't need OpenCode Console
(hosted, paid, data leaves our server). We copy four of its ideas:

| OpenCode Console idea | Our version |
|---|---|
| Marked block in `cordis.patch.yml`, rewritten each sync | We own the container, so `userd` renders whole `--patch` files (already done for catalog and launcher patches in `docker/dsh/entrypoint.sh`); no in-place editing |
| Credentials answered from memory (`apiKeyEnv` + plugin realm, `!!js` MCP config) | Same, in our `agent-os-guard` harness plugin; secrets come from `userd` over the local socket, never land in `DSH_HOME` |
| Tool-call guard with a permission vocabulary | Layer 1 of the security manager in the sandboxes spec, with OpenCode's tool→permission mapping as the starting table (MIT, credited) |
| Agents as Markdown with `mode`/`permissions` | Coding specialists rendered as DSH agent presets |

### Options

| Option | For | Against |
|---|---|---|
| A. Use OpenCode Console + `setup deepseek-harness` as is | Works today | Hosted and paid; models, policies and usage go through opencode.ai; one person's `~/.dsh`, not our per-person containers |
| B. Run OpenCode's own server per person as the coding engine | Mature coding agent, own TUI/web | A second agent server and UI beside DSH; conversations would not be in DSH logs, so not in our list |
| **C. Copy the Console pattern on our side (recommended)** | Reuses `catalogd`/`userd` and DSH's own coding bundles; keeps data on our server; one UI | We build the guard plugin and dev image ourselves |

Recommendation: C. B stays possible later as a delegate through
`subagent-oar` (open question 2), not as the main engine.

## Scope and non-goals

In scope: a workspace kind `coding`; repo checkout on create; a dev image
with toolchains and language servers; the DSH coding bundles turned on for
coding workspaces; coding specialists; the guard plugin's permission rules
for coding; keeping secrets out of files.

Not in scope: running OpenCode itself as a second agent server; using
OpenCode Console; reading `opencode.json` or `.opencode/agents` from repos
(possible later import, see open questions); a code editor in the browser.

## User flow

1. The person opens the DSH Plugins page and connects their own GitHub
   account (device flow). Until they connect, clone, push and `gh` fail
   closed. See [GitHub access (CW4)](#github-access-cw4).
2. On `/m/workspaces` the person clicks **New coding workspace** and picks
   one or more GitHub repositories they can access (or pastes Git URLs),
   each with a branch. **Add repository** on an existing coding workspace
   adds another one later. The **Image** card on the same page chooses the
   container image for the next start
   ([Custom coding image](dsh-coding-image.md)).
3. `userd` clones each into `/workspace/<slug>/<name>/`, writes
   `.agent-os/workspace.yaml` with `kind: coding`, and detects toolchains
   across all repos (`package.json`, `pyproject.toml`, `Cargo.toml`,
   `CMakeLists.txt`, `go.mod`).
4. The person opens the workspace in Agent Cloud. New threads default to the
   **coder** specialist; **planner** and **reviewer** are also offered.
5. The agent has `lsp` (go to definition, references, symbols, diagnostics),
   `enter_worktree`/`exit_worktree`, watchable terminals, and the change
   request panel (GitHub PRs) from DSH's existing bundles.
6. Pushing and opening a PR use a short-lived GitHub token that the GitHub
   App connector hands to `git` (credential helper) and `gh` (wrapper), never
   a file. After Connect, those actions run as the person's GitHub login.
   See [GitHub access (CW4)](#github-access-cw4).

## Interfaces

### Workspace manifest additions

```yaml
# /workspace/<slug>/.agent-os/workspace.yaml
kind: coding                 # default: general
repos:                       # one or more; each cloned to /workspace/<slug>/<name>/
  - name: web                # folder name, [a-z0-9][a-z0-9-]{0,39}, unique in the workspace
    url: https://github.com/<owner>/web.git
    branch: main
  - name: api
    url: https://github.com/<owner>/api.git
    branch: main
toolchains: [node, python, rust, cpp]   # union over all repos, detected on create, editable
lsp: auto                    # auto = servers for the detected toolchains (CW1: toolchains)
specialists:
  default: coder
```

### DSH bundles turned on for `kind: coding`

All exist in our pinned DSH (`vendor/dsh`, rc.4); we only enable them in the
patch `userd` renders for coding workspaces.

| Need | DSH package |
|---|---|
| Code navigation | `dsh-lsp`, `dsh-lsp-stdio` (servers per toolchain), `dsh-tool-lsp` |
| Worktrees + change requests | `dsh-experimental-forge-bundle` (worktree runtime, `tool-worktree`, `forge-github`), `dsh-experimental-sandbox-policy-git` |
| Long-running commands | `dsh-experimental-terminal-bundle` |
| Delegating to another coding agent (later) | `dsh-experimental-subagent-oar` (registry includes `claude`, `codex`, `opencode`) |

The patch we render expands the bundles into their own rows (`id` + `name`,
the names in `vendor/dsh`); `worktree` loads `sandbox-policy-git` itself, so
the sandbox-policy row of the forge bundle is not listed separately. What
CW1 renders (one `insert` entry, in this order):

| Row id | Package | Notes |
|---|---|---|
| `lsp`, `lsp-stdio`, `tool-lsp` | `@deepseek-ai/dsh-lsp`, `-lsp-stdio`, `-tool-lsp` | Only when at least one wanted server is installed; `lsp-stdio.config.servers` lists them |
| `worktree`, `tool-worktree`, `forge`, `forge-github`, `forge-gitlab`, `forge-session`, `forge-panel` | `@deepseek-ai/dsh-experimental-worktree`, `-tool-worktree`, `-forge`, `-forge-github`, `@deepseek-ai/dsh-forge-gitlab`, `@deepseek-ai/dsh-experimental-forge-session`, `@deepseek-ai/dsh-experimental-client-ui-forge` | The forge bundle's rows; `forge-github` gets its `ghCommand` in CW4 |
| `optional-persistent-terminals` | group (`cordis:group`, `group: true`, `isolate: {terminals: true}`) with `optional-terminal-registry` (`@deepseek-ai/dsh-terminal`), `optional-terminal-panel` (`@deepseek-ai/dsh-terminal-panel`), `optional-tool-terminal` (`@deepseek-ai/dsh-tool-terminal`) | None of the row ids exists in the web-app profile, so the insert never collides |

The terminal panel's default `preferredShells` is a `!!js` expression and the
restricted YAML parser rejects tags, so the rendered panel row has no `config`
and the default (`[]`: the platform's shell) applies.

LSP rows (example rendered for `toolchains: [node, python, rust, cpp]`):

```yaml
- name: '@deepseek-ai/dsh-lsp-stdio'
  config:
    servers:
      typescript:
        command: typescript-language-server
        args: ['--stdio']
        extensionToLanguage: { '.ts': typescript, '.tsx': typescriptreact, '.js': javascript }
      python:
        command: pyright-langserver
        args: ['--stdio']
        extensionToLanguage: { '.py': python }
      rust:
        command: rust-analyzer
        extensionToLanguage: { '.rs': rust }
      cpp:
        command: clangd
        extensionToLanguage: { '.c': c, '.h': c, '.cc': cpp, '.cpp': cpp, '.hpp': cpp }
```

Toolchain detection on create: `package.json` → node, `pyproject.toml` or
`requirements.txt` → python, `Cargo.toml` → rust, `CMakeLists.txt`,
`Makefile` with C sources, or `compile_commands.json` → cpp. clangd works
best with `compile_commands.json`; the coder specialist's instructions say
to generate it (`cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON`).

### Coding specialists (agent presets)

Modelled on OpenCode's build/plan agents and its reviewer example.

| Specialist | Mode | Allowed |
|---|---|---|
| `coder` | primary | read, edit, shell, lsp, worktree, terminal, subagent → `reviewer` |
| `planner` | primary | read, glob, grep, lsp, web; edit/shell denied (writes only to `.agent-os/plans/`) |
| `reviewer` | subagent | read, glob, grep, lsp, `git diff`/`git log` shell only |

They ship as catalog specialists (`llm-agents` `catalog/specialists/`) so a
person or workspace can override them like any other specialist.

### Dev image

`agent-os/dsh-dev` = our DSH image plus `ripgrep`, `gh`, and one layer per
language. `git` and `gh` are required in every coding container (decided
2026-12-20): the image build fails if either is missing, and the GitHub App
connector's `gh` wrapper sits in front of the real `gh`.

| Language | Runtime / build | Language server |
|---|---|---|
| TypeScript / JavaScript (Node.js, web front and back ends) | Node 24 and pnpm (already in the DSH image), `npm`/`npx` | `typescript-language-server` |
| Python | `python3`, `uv` | `pyright` |
| Rust | `rustup` stable toolchain, `cargo` | `rust-analyzer` |
| C and C++ | `build-essential` (gcc, g++, make), `cmake`, `ninja`, `gdb` | `clangd` |

Go (`gopls`) and other languages are later layers. Web projects can run a
dev server in a watchable terminal (`terminal-bundle`); viewing it from the
browser is deferred to a later slice (decided 2026-12-19). `userd` starts a person's container
from `dsh-dev` when they have at least one coding workspace, else the slim
image, unless they saved a different image
([Custom coding image](dsh-coding-image.md)). When `sandboxd` exists (sandboxes spec), toolchains move into the
sandbox image and DSH runs tools there over its SSH provider, so the DSH
image stays slim.

### Guard plugin permission rules (coding)

`agent-os-guard` adopts OpenCode's tool→permission mapping (section above).
Defaults for coding workspaces:

| Action | Default |
|---|---|
| `read`, `glob`, `grep`, `lsp` inside the workspace | allow |
| `edit` inside the workspace | allow |
| `shell` | allow, except `git push --force`, `rm -rf /`, writes outside `/workspace/<slug>` → deny |
| `external_directory` | deny (other workspaces, `DSH_HOME`) |
| opaque code (`run_code`, `workflow`, `terminal_*`) | allow in the sandbox; deny on the DSH host until sandboxd |
| `webfetch` | allow-list (package registries, docs) as in the egress rules |

### GitHub access (CW4)

DSH has a connector framework (Plugins page accounts, credential store,
sign-in flows) and connectors for Feishu, DingTalk, WeCom, Linear, Notion and
Tencent, but **no GitHub connector**. Its only GitHub piece,
`dsh-experimental-forge-github` (PR panel), runs `gh` with every variable
named `*TOKEN*`, `*KEY*`, `*SECRET*` or `*PASSWORD*` removed and expects
`gh auth login`; its `ghCommand` option can point to a wrapper. So a
`GH_TOKEN` in the container would not reach it, and `gh auth login` would put
a long-lived token in a file.

We therefore write a general DSH harness plugin, the **GitHub App
connector** (`@jolearningusa/dsh-github-app`), specified in llm-agents
[`docs/specs/github-app-connector.md`](https://github.com/jolearningusa/llm-agents/blob/main/docs/specs/github-app-connector.md)
and published to the community from there. It serves tokens over a Unix
socket in the person's container to a Git credential helper and a `gh`
wrapper. GitHub's own MCP server (DSH Plugins → Connectors → **Add MCP
server**) is not a substitute: it gives API tools but no Git transport, so it
cannot clone, build and push a workspace; the connector spec compares the two
and plans an optional slice where the connector also feeds GitHub's MCP
server.

**Decision (user, 2026-12-20, later the same day):** a person connects their
own GitHub account on the DSH Plugins page. Agent OS runs the connector in
its `user` mode (GA4, device flow). The earlier same-day decision that Agent
OS would run `broker` mode and open PRs as `<app>[bot]` is superseded.
People still must not paste long-lived tokens into files. The connector
keeps `app` and `broker` as available modes for other hosts; they are not
the Agent OS user-facing path.

```text
person's DSH container                         GitHub
  DSH Plugins page ── Connect ──► device flow (https://github.com/login/device)
  git ──credential helper──┐
  gh (wrapper) ────────────┼─► plugin socket ──► GitHub API as the person
  forge-github (ghCommand) ┘   (in DSH host)      (user token from the grant)
```

**What the person does on the DSH Plugins page** (same steps as the
connector spec):

1. The Plugins page shows **GitHub App: Agent OS**. The account starts as
   **Not connected**. `userd` renders the connection; the person does not
   edit that row.
2. **Connect** shows a code and opens GitHub's device-flow page
   (`https://github.com/login/device`). The person enters the code and
   authorizes the App as themselves.
3. After GitHub returns the grant, the page shows **Connected as `<login>`**.
   Clone, `git push`, `gh` and the PR panel then act as that login.
4. **Disconnect** revokes the grant. Further GitHub actions fail closed
   until the person connects again.

The grant (access token and refresh token) lives in DSH's credential store.
People never paste a personal access token, App private key or other
long-lived token into a file, a form, or the container environment.

**What `userd` renders for a coding workspace** (CW4 adds these to the CW1
rows):

```yaml
- id: github-app
  name: '@jolearningusa/dsh-github-app'
  config:
    connections:
      - id: agent-os
        host: github.com
        mode: user
        owners: ['*']
        clientId: <GitHub App Client ID>   # public; not a secret
- name: '@deepseek-ai/dsh-experimental-forge-github'
  config:
    hosts: [github.com]
    ghCommand: /usr/local/bin/gh                     # the connector's wrapper
```

The `dsh-dev` image installs the real `gh` in `/usr/bin`, links the wrapper to
`/usr/local/bin/gh`, and sets the credential helper in `/etc/gitconfig`, so
nothing is written to the person's home. CW2's clone step uses the same
user-mode grant: if the person is not connected, clone fails and
`/m/workspaces` tells them to connect on the Plugins page.

**One GitHub App per platform (decided 2026-12-20).** Each agent platform
that pushes code gets its own GitHub App: live Agent OS, staging (installed
only on test repositories), and any other host (OpenClaw, Hermes, a laptop
DSH). That keeps permissions, installed repositories, revocation and the
Client ID separate per platform. For Agent OS's user-facing path the App
enables device flow and issues user tokens; the private key is not copied
into a person's container. A leaked key or Client ID is rotated on that App
alone.

**Owner setup (once per platform):** the platform's owner creates the App
from Agent OS itself, on `/m/admin/github` (CW4a, below). The App is
created in the jolearningusa org with webhook off; Contents and Pull requests
read/write; Metadata, Checks, Actions, Commit statuses read; installable
only on this account. The owner then turns on device flow, installs it on
the repositories people may use, and Agent OS keeps the Client ID in
platform config (`userd` renders it as `clientId`). People never receive the
private key. An App owned by someone else (such as the Claude GitHub App
already on the org) cannot be used: we need our own Client ID and install.
The manual steps in the connector spec stay as the fallback for a host
without this page.

#### Owner setup from the web app (CW4a)

The user asked (2026-12-21) whether the App can be created from our web app
instead of by hand on github.com. It can, with GitHub's
[App Manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):
our page sends GitHub a description of the App, the owner confirms on
github.com, and GitHub hands Agent OS the App's ID, Client ID and private key
directly. Nobody copies an ID or a `.pem` by hand. The owner still clicks on
github.com three times (create, enable device flow, install), because GitHub
asks the org owner to confirm each of those itself.

Prior art: Anthropic's [claude-code-action](https://github.com/anthropics/claude-code-action)
(MIT) ships the same first half, a static page (`docs/create-app.html`) that
POSTs `github-app-manifest.json` to GitHub. Its `redirect_url` points back to
GitHub, so its users still download the `.pem` and install the App by hand.
We reuse that form pattern; the callback, code exchange, storage and the
device-flow and install checks below are ours. Claude Code's
`/install-github-app` installs Anthropic's own Claude App, whose Client ID
and key we cannot have, so it does not apply.

**Page:** `/m/admin/github`, listed on `/m/` only for people whose authd role
is `admin`; `userd` answers `403` to everyone else. It shows the stack
(`agent-os` or `agent-os-staging`) and one card with three steps, each with
its state:

| Step | Owner clicks | What happens | Done when |
|---|---|---|---|
| 1. Create | **Create GitHub App** (org field, default `jolearningusa`; name field, default `Agent OS` for live, `Agent OS staging` for staging) | Browser POSTs the manifest to `https://github.com/organizations/<org>/settings/apps/new?state=<state>`; owner may rename (App names are unique on GitHub) and clicks **Create GitHub App** there; GitHub redirects to `redirect_url?code=…&state=…`; `userd` checks `state` and calls `POST https://api.github.com/app-manifests/{code}/conversions` | Response stored; page shows App name, App ID, Client ID and a link to the App |
| 2. Device flow | **Open App settings** (`https://github.com/organizations/<org>/settings/apps/<slug>`), tick **Enable Device Flow**, Save, then **Check** | `userd` sends `POST https://github.com/login/device/code` with the Client ID: `device_flow_disabled` means not yet; a code means on (the code is dropped, never shown or polled) | Check succeeds |
| 3. Install | **Install on repositories** (`https://github.com/apps/<slug>/installations/new`); owner picks repositories on GitHub | GitHub redirects to `setup_url?installation_id=…&setup_action=install`; `userd` confirms the installation belongs to this App (`GET /app/installations/{id}` with an App JWT) and lists its repositories with an installation token. Our link carries a `state`; a return without one (an install changed on GitHub directly) only shows a note, and **Refresh from GitHub** re-reads every installation with the App JWT | At least one installation; page lists its account and repositories, with **Change repositories** going back through the install link |

When all three are done, `userd` renders the stored Client ID into each
person's `github-app` row on their next DSH start. Before that, coding
workspaces show "GitHub App not set up yet, ask an admin" instead of a
Connect button. A `GITHUB_APP_CLIENT_ID` in the stack's `.env` (an App made
by hand) is used only when no App is stored, and the page says so.

**How the ID reaches the plugin (fixed 2026-12-25).** The `github-app` row can
come from three layers: the coding patch, the plugin's own bundle patch when
a person installed it from Discover, or the catalog. Only the coding patch
carried our Client ID, so a person who installed the plugin from Discover
without a coding workspace saw "Misconfigured: client ID not set" even with
the App ready. `userd` therefore also writes `agent-os-github.patch.yml` in
every person's DSH home at each start, and the entrypoint passes it as the
last `--patch` layer. It never inserts the plugin; it is an override by row
id (`id: github-app`): with a ready App and the person allowed, it replaces
the row's `config` with our connection; for a person the admin did not allow,
it sets `disabled: true`; with no real Client ID it is not written.

**Who may connect GitHub (asked by the user 2026-12-21).** The same page
has a **People** card. Access is set per platform:

- **Who:** **Everyone** (default) or **Only these people**, a checkbox list
  of authd users (email and name). Admins are not added automatically.
- **Enforced by `userd`**, not by the browser: it renders the `github-app`
  connection row only for people on the list. For anyone else the DSH
  Plugins page shows no GitHub account, and clone, `git push` and `gh` fail
  closed exactly as before Connect. (The `forge-github` row stays; without a
  connection its `gh` wrapper has no token. A "GitHub is not enabled for
  you" line on `/m/workspaces` is later work.)
- **Optional GitHub check:** **Only GitHub members of `<org>`**. After
  Connect, the connector calls `GET /user` and
  `GET /user/memberships/orgs/<org>` with the person's own token; a login that
  is not an active member is refused (`403 github-app/not-org-member`) and
  the grant is dropped from DSH's credential store. Private org membership is only
  visible with the organization permission Members: read, so the manifest
  asks for it. Needs the connector
  option `requireOrgMember` (llm-agents GA4 follow-up); not built in the
  first CW4a PR, so the page does not offer it yet.
- **Changes:** adding or removing a person takes effect on their next DSH
  start. The page offers **Apply now**, which restarts every running DSH
  that has a coding workspace (open turns end, as on any restart), so a
  removed person loses the connection at once. Their grant on GitHub stays until
  it expires or they revoke it under GitHub Settings → Applications; with
  the row gone, nothing in Agent OS can use it.
- Stored in `github-app/app.json` as `access: { mode: everyone | listed,
  emails: [<lower-case sign-in email>] }`: `userd` knows people by email (its
  registry), not by authd user id. Logs record the mode and a count, never
  emails.

GitHub itself still limits each person to repositories that both they and
the App's installation can reach, so the list decides *who* may connect and
the installation decides *which* repositories.

**Manifest** (built by `userd`; URLs are the platform's own address, for
live the tailnet URL; GitHub only redirects the owner's browser there, it
never calls them, so a tailnet-only address works):

```json
{
  "name": "Agent OS",
  "url": "<platform URL>",
  "description": "Agent OS coding workspaces: clone, push and open PRs as the person who connected.",
  "public": false,
  "redirect_url": "<platform URL>/m/admin/github/created",
  "setup_url": "<platform URL>/m/admin/github/installed",
  "setup_on_update": true,
  "request_oauth_on_install": false,
  "hook_attributes": { "url": "<platform URL>/m/admin/github/webhook", "active": false },
  "default_events": [],
  "default_permissions": {
    "contents": "write", "pull_requests": "write", "metadata": "read",
    "checks": "read", "actions": "read", "statuses": "read",
    "members": "read"
  }
}
```

The manifest has no field for device flow, so step 2 stays a click on
GitHub. Expiring user tokens (8 h, 6-month refresh) are on by default for new
Apps, so there is nothing to set. Issues and Workflows permissions are left
out; the owner can add them later on GitHub, and people are asked to accept
the new permissions.

**Where the result lives:** `userd` writes two files in its data directory,
owned by its uid and mode `0600`:

- `github-app/app.json`: org, App ID, slug, Client ID, HTML URL, installation
  ids, creation time and the creating admin's user id. Not secret, but only
  `userd` reads it.
- `github-app/secret.json`: `pem`, `client_secret`, `webhook_secret` from the
  conversion. Used only by `userd` to sign App JWTs for step 3 and status.
  Never sent to a browser, a person's container, a log or the catalog. Not
  needed by `user` mode itself; kept so the page can show installation
  status and so a later `broker` host can reuse the App without a new key.

**Safety rules:**

- `state` is 32 random bytes, stored server-side with the admin's user id,
  single use, valid 10 minutes. `/created` and `/installed` refuse a request
  without a matching state or from another user (`/installed` binds the
  installation only when the App record exists and the JWT check passes).
- The `code` is exchanged at once (GitHub allows one hour) and never logged.
  Logs carry stack, org, App ID, slug, installation ids and status codes only.
- One App per platform: while an App is stored, **Create** is hidden. **Forget
  this App** (with a typed confirmation) deletes both local files; it does
  not delete the App on GitHub, and the page links to the App's Advanced
  settings for that. Live and staging each have their own `userd` data, so
  each gets its own App with its own key.
- The page sets `Content-Security-Policy: form-action 'self' https://github.com`
  so the manifest form can post to GitHub and nowhere else.
- `userd` needs outbound HTTPS to `github.com` and `api.github.com`.

**Who the commits and PRs belong to:** after Connect, GitHub sees the
person's login. The commit author is still the name and email `userd` sets
in the workspace's Git config. PRs open under that person's GitHub account.

**`broker` remains an available connector mode**, specified in llm-agents,
for a host that wants installation tokens and PRs as `<app>[bot]`. Agent OS
does not run a `github-broker` service for the user-facing path.

## Boundaries: security, privacy, data

- No token in any file under `DSH_HOME` or `/workspace`: model keys, MCP
  headers and GitHub access tokens are answered from plugin memory. The
  GitHub user-mode grant (access token and refresh token) lives only in DSH's
  credential store, like every other DSH connector grant.
- GitHub access (decided 2026-12-20, later the same day): a person connects
  their own GitHub account on the DSH Plugins page (`user` mode, device
  flow). The connector answers clone, push and `gh` with that person's
  short-lived user token, and only for repositories in one of the person's
  coding workspaces that the person and the App can both reach. Before
  Connect, those actions fail closed. People never paste personal tokens.
  Details in [GitHub access (CW4)](#github-access-cw4).
- A coding workspace's tools can't read another workspace's folder
  (`external_directory` deny) or the person's DSH home.
- Logs stay content-free (ids, repo names, commit SHAs, timings).

### Several repositories in one workspace

A DSH workspace is one directory; DSH has no notion of "several repos", but
everything Git-aware in DSH follows the nearest `.git` of where the session
works, so several clones side by side work without DSH changes:

```text
/workspace/<slug>/                 workspace root, not a Git repo
  AGENTS.md                        written by userd: lists the repos and how they relate (editable)
  .agent-os/workspace.yaml
  web/   (.git, AGENTS.md, .dsh/skills/)
  api/   (.git, AGENTS.md, .dsh/skills/)
```

| DSH behaviour | With several repos |
|---|---|
| Instructions (`context/agent-instructions`) | A session at the root (no `.git` above it) loads the root `AGENTS.md`; once the agent reads or edits files in `web/`, the next request adds `web/AGENTS.md` |
| Project skills (`skill-filesystem`, rank 100/200) | Come from the project root of the session's working directory: the root's `.dsh/skills` at the root, `web/.dsh/skills` after the session moves into `web/` (`working_directory` tool) |
| Worktrees, change request panel (`forge-bundle`) | Per checkout: the agent moves into a repo first, then `enter_worktree`; each repo's PRs show for that repo |
| LSP (`tool-lsp`) | The server's root is the session's working directory (`ctx.workingDirectory`). At the workspace root, `rust-analyzer` may not find a `Cargo.toml`, so the coder specialist's instructions say to move into a repo before code navigation. Confirming per-server behaviour at the root is part of AC-2 |
| GitHub tokens | One user token per connected person, served from the grant after Connect (unchanged across repos) |

A single-repo workspace uses the same layout with one entry in `repos`, so
there is one code path.

## Failure modes

- Clone fails (no access, network): that repo's folder is left out and its
  error shows on `/m/workspaces` with a retry; the other repos are cloned.
- GitHub not connected: clone, `git push` and `gh` fail closed with a
  message to connect on the DSH Plugins page; no token is minted.
- Two repos with the same `name`: refused at create with
  `workspace/duplicate-repo-name`.
- Language server missing from the image: `dsh-lsp-stdio` refuses to load
  *all* servers when one command is missing, so `userd` renders only servers
  whose binary is present in the image.
- GitHub App not set up (no stored App, no `GITHUB_APP_CLIENT_ID`): no
  `github-app` connection is rendered; coding workspaces say "ask an admin".
- Manifest conversion fails (code older than an hour, reused, GitHub down):
  nothing is stored; the page shows GitHub's status and a **Start again**
  button. An App GitHub did create is then orphaned on GitHub; the page
  links to the org's GitHub Apps list so the owner can delete it.
- Device flow check says disabled after the owner saved: GitHub can take a
  few seconds; **Check** can be pressed again.
- Installation removed or suspended on GitHub: the status call returns
  404/403; the page shows step 3 as not done, and Connect keeps working only
  for repositories in installations that remain.
- Guard plugin fails to load: `agent-loop` waits on it (as OpenCode does), so
  no agent runs rather than running unguarded.

## Acceptance criteria

- AC-1: Creating a coding workspace from two GitHub URLs clones them into
  `/workspace/<slug>/<name>/`, writes `kind: coding` with both in `repos`,
  and writes a root `AGENTS.md` naming both.
- AC-1b: In that workspace, a session that edits a file in one repo gets that
  repo's `AGENTS.md` in its next request, and `enter_worktree` after moving
  into that repo creates the worktree in that repo only.
- AC-2: In a coding workspace thread, the `lsp` tool returns a definition in
  a TypeScript, a Python, a Rust and a C++ file of the checked-out repo.
- AC-3: `enter_worktree` creates a worktree and the session's file writes
  land there; the change request panel shows the branch.
- AC-4: The coder, planner and reviewer specialists are offered; planner's
  `edit` outside `.agent-os/plans/` is refused by the guard.
- AC-5: `grep -r` for the model key and GitHub token over `DSH_HOME` and
  `/workspace` finds nothing after a push.
- AC-6: A general (non-coding) workspace shows none of the coding bundles.
- AC-7: After the person connects GitHub on the DSH Plugins page, a coding
  workspace thread can `git push` and `gh pr create` to a repository in that
  workspace with no prompt; the PR panel shows the PR under the person's
  GitHub login. Before Connect, the same actions fail closed. The connector
  refuses a repository that is in none of the person's coding workspaces.
- AC-8: On a stack with no App, an admin completes `/m/admin/github` steps
  1-3 using only clicks on our page and on github.com: the page then shows
  App ID, Client ID, device flow on and the installed repositories; a
  person's next DSH start renders that Client ID; `secret.json` is `0600`
  and no response body, page or log line contains the `pem`,
  `client_secret` or the manifest `code`. A non-admin gets `403`; a
  `/created` call with a wrong or reused `state` is refused.
- AC-9: With **Only these people** and person A listed, B not: A's DSH has
  the GitHub account and can push; B's has none and `git clone` of a
  private repo in B's coding workspace fails closed. Removing A with
  **Apply now** restarts A's DSH without the connection. (Later, with the
  connector's `requireOrgMember`: a non-member's Connect ends in
  `github-app/not-org-member`.)

## Verification

```bash
# in the person's container
ls /workspace/<slug>/.git && cat /workspace/<slug>/.agent-os/workspace.yaml
which typescript-language-server pyright-langserver rust-analyzer clangd
grep -rl "$DEEPSEEK_API_KEY" /data/dsh-home /workspace || echo clean
```

Plus Playwright screenshots of the DSH Plugins page GitHub Connect flow, the
New coding workspace form, and a thread using `lsp` and the change request
panel.

### Implementation: CW1

Decided while building CW1 (2026-12-20); the rest of the spec is unchanged.

- **One config tree per container.** DSH has one profile per person, not per
  workspace. The coding rows are therefore rendered into one file,
  `<DSH_HOME>/agent-os-coding.patch.yml`, written by `userd`
  (`docker/platform/coding.mjs`: `renderCodingPatch`, `writeCodingPatch`) on
  container start and after any workspace create/update. A person with no
  `kind: coding` workspace has no file and the entrypoint passes no `--patch`
  (`${coding_patch:+--patch "$coding_patch"}`), so none of the rows load: that
  is how AC-6 holds for a container that may hold both general and coding
  workspaces. The flag comes after the specialists patch and before
  `--host`. The file is plain YAML (no tags), written to a temp file and
  renamed, mode `0600`, and removed when the last coding workspace turns
  general (rollback: set `kind: general`).
- **LSP servers.** `toolchains` is the set of languages a person's coding
  workspaces want (`lsp: auto` adds nothing beyond it; a list such as
  `lsp: [rust, python]` adds those). Only servers whose binary exists in the
  container are listed (`typescript-language-server`, `pyright-langserver`,
  `rust-analyzer`, `clangd`), because one missing command makes
  `dsh-lsp-stdio` refuse every server. With no server installed the three LSP
  rows are left out; the forge and terminal rows are still rendered.
- **Manifest fields** (`docker/platform/workspaces.mjs`,
  `schemas/workspace.schema.json`). `kind` is `general` (default; never
  written to the file) or `coding`. `repos[].name` is
  `^[a-z0-9][a-z0-9-]{0,39}$` (not starting with `-`), at most 32 repos,
  `url` up to 500 characters without whitespace or quotes and with a
  `scheme://` form, `branch` `[A-Za-z0-9._/-]{1,100}` without `..`; a
  repeated name is `workspace/duplicate-repo-name`. `toolchains` and `lsp`
  list only `node`, `python`, `rust`, `cpp`. A coding workspace created
  without `lsp` gets `lsp: auto`. Creating/updating `kind: general` with
  `repos`/`toolchains`/`lsp` is refused (`path: kind`); omitting `kind` while
  giving any of them makes a coding workspace. `listWorkspaces` rows carry
  `kind`, `repos`, `toolchains` and `lsp`; `POST /workspaces` and
  `POST /workspaces/update` accept them.
- **Image choice.** `USERD_IMAGE_DEV` (compose: `${STACK:-agent-os}-dsh-dev:local`)
  is used by `userd` when a person has a coding workspace, else
  `USERD_IMAGE`; empty `USERD_IMAGE_DEV` keeps the slim image always. The
  choice is made when `userd` builds the container config, so it takes effect
  at the person's next start; a running container is not replaced. PR 164
  also lets the person save a preset or custom reference
  (`users[email].image`); that saved name wins over the automatic pick.
  Contract checks, host presence, and deploy of custom images are specified
  in [Custom coding image](dsh-coding-image.md), not here.
- **`dsh-dev` image** (`docker/dsh/Dockerfile` with `DSH_VARIANT=dev`, compose
  service `dsh-dev`, profile `multiuser`, no ports or mounts). The toolchains
  are their own stage, without DSH in it, and the built DSH is copied on top,
  so a deploy does not reinstall them (changed 2026-12-24; before, the image
  was built on the slim image, which also meant it got the DSH of the
  previous deploy). `deploy.sh --refresh-base` renews them. Both variants
  carry the BYOC custom-image contract labels from the final stage
  (`io.agent-os.dsh.contract-version`, `io.agent-os.dsh.version`); the dev
  variant sets its own title (`Agent OS DSH (coding)`) through
  `DSH_IMAGE_TITLE`, inherited from the shared build args. Contents:
  apt `git gh ripgrep python3 python3-pip python3-venv build-essential cmake
  ninja-build gdb clangd`; `uv` via pip; `typescript-language-server`,
  `typescript`, `pyright` globally via npm; Rust stable via rustup in
  `/usr/local` with the `rust-analyzer` component. The build asserts every
  one of those commands is on PATH (`git` and `gh` included: the build fails
  if either is missing) and that `typescript-language-server --version`,
  `rust-analyzer --version`, `clangd --version`, `git --version` and
  `gh --version` exit 0. `pyright-langserver` has no such flag, so the build
  starts it with `--stdio` and requires an answer to an LSP `initialize`
  request (`docker/dsh/check-lsp.mjs`). CW1 installed the
  real `gh` only. CW4 adds the wrapper at `/usr/local/bin/gh`, the
  credential helper in `/etc/gitconfig`, and `ghCommand`.
  `scripts/platform/deploy.sh` restarts containers on an old `dsh-dev` image
  after `docker compose up --build`, like it does for the slim image.
- **Tests** (`docker/platform/coding.test.mjs`, `tests/test_dsh_docker.py`
  `DshCodingWorkspaceCw1Test`): manifest validation and round-trip, the
  rendered rows with and without servers, the plain-YAML output, the patch
  file's life cycle, `userd` choosing `dsh-dev` only for coding people, the
  per-person image choice (set, restart, clear, bad input, bearer protection),
  and the entrypoint passing the patch last only when the file exists.
  Building the image and running the bundles in a container (AC-2, AC-3, AC-6
  in a live DSH) needs a build on a machine with Docker and is recorded in the
  PR.

### Implementation: CW2 (forms and manifest, no clone yet)

Built 2026-12-21 with the user's constraint that CW3, CW4's clone step and
the GitHub picker are not ready, so nothing may actually clone or push yet.

- **`/m/workspaces`** (`docker/access-gate/gate.mjs`) gains **New coding
  workspace** (title, icon, a `name url [branch]` textarea parsed by
  `parseRepoLines`, and an optional toolchain list) and **Add repository** /
  **Remove** on each coding card. `create-coding` posts `kind: coding` with
  the parsed `repos`/`toolchains` to `userd`; `repo-add` / `repo-remove` post
  to the new `/workspaces/repo` route. Redirects carry a notice telling the
  person to connect GitHub on the DSH Plugins page before cloning (CW4).
  Coding cards show the recorded repos, toolchains, `lsp` and the fail-closed
  hint. Same-origin form posts only, as with the other `/m/` pages.
- **`userd`** adds `/workspaces/repo` (`addWorkspaceRepo`), which reads the
  manifest and reuses `updateWorkspace` for validation, so the browser never
  sends a whole repo list back. It answers `clone: 'pending'`.
- **`docker/platform/workspaces.mjs`**: `detectToolchains` maps root marker
  files (`package.json`, `pyproject.toml`/`requirements.txt`, `Cargo.toml`,
  `CMakeLists.txt`/`Makefile`/`compile_commands.json`) to `node`, `python`,
  `rust`, `cpp`; `detectWorkspaceToolchains` takes the union over checkouts;
  `agentsMd` / `writeAgentsMd` keep the root `AGENTS.md` naming every repo
  (AC-1's file, with no URLs or credentials). `createWorkspace` detects
  toolchains when the form leaves them empty and writes `AGENTS.md`;
  `updateWorkspace` rewrites it when repos change.
- **No clone**: until CW4 there are no checkout directories, so detection is
  empty and the manifest is the only side effect. AC-1's clone step, AC-7's
  push and the GitHub picker remain later slices (CW4). The coding specialists
  and the guard permission table landed in CW3, below.
- **Tests**: `docker/platform/workspaces.test.mjs` (marker detection,
  AGENTS.md, add/remove/duplicate/general refusal, the userd route, both gate
  forms and notices) and `tests/test_dsh_docker.py`
  `DshCodingWorkspaceCw2Test` (static no-clone assertions).

### Implementation: CW3 (specialists and the guard permission table)

Built 2026-12-21, offline: no clone, push, GitHub credential or new Docker
service. CW3 owns the presets, the permission table and the decision function;
the Cordis bundle that enforces the table is a catalog harness plugin (see
[Layer A](dsh-sandboxes-sharing-security.md)), so this slice never loads a
package that is not installed.

- **Catalog starters.** `docker/catalog/specialists/specialist.coder.yaml`,
  `.planner.yaml` and `.reviewer.yaml` carry the personas and the `coder →
  reviewer` delegation. `scripts/platform/fetch-catalog.sh` copies them into
  `<catalog>/specialists/`, which `userd`'s `listSpecialists` reads as
  read-only catalog starters; `/m/specialists` shows them and a person or a
  workspace can copy one into its own layer to override it (W3).
- **Manifest.** `createWorkspace` writes `specialists: { default: coder,
  items: [catalog:coder, catalog:planner, catalog:reviewer] }` for a coding
  workspace (`applyCodingFields` adds the same fragment to existing coding
  workspaces on their next edit). Switching `kind` back to `general` removes
  the coding fields and only the starters we added, so AC-6 holds. A person's
  own specialist settings are untouched.
- **Guard table.** `docker/platform/coding-guard.mjs` holds the DSH tool →
  OpenCode permission mapping, the coding defaults (read/edit/shell,
  `external_directory` deny, opaque code denied on the DSH host until
  sandboxd, webfetch allow-list, shell denials) and the per-specialist
  overrides. `guardDecision()` returns the allow/deny with a model-visible
  reason; AC-4's planner rule (edit only inside `.agent-os/plans/`) and the
  reviewer's `git diff`/`git log`-only shell are decided here and tested
  offline. `guardRow()` is the patch row that carries the table to the plugin:
  `renderCodingPatch` inserts it only when `guardPlugin` names a catalog
  bundle (`DSH_GUARD_PLUGIN` in `userd`), empty by default because DSH
  refuses a profile that names a missing package. The plugin's
  `tools/pre-execute` hook consumes the same table when the catalog ships it.
- **Tests**: `docker/platform/coding-specialists.test.mjs`,
  `docker/platform/coding-guard.test.mjs`,
  `tests/test_dsh_docker.py` `DshCodingWorkspaceCw3Test`, and the
  `test_platform_deploy.py` fetch-catalog check. The live parts of AC-4 (an
  in-container refusal), AC-1's clone and AC-7's push still need a running
  stack and are CW4.
- **Image.** The DSH image copies `coding-presets.mjs` and `coding-guard.mjs`
  into `/usr/local/lib/platform/` with the other `userd` modules.
  `workspaces.mjs` imports the presets and `coding.mjs` imports the guard, so
  `userd` cannot start if either file is missing from the image.

### Implementation: CW4

Decided while building CW4 (2026-12-21); CW4a (`/m/admin/github`) is not in
this slice.

- **Plugin pin.** The `llm-agents` submodule is pinned at
  `f4be9a22a15cfa37372957323fad6c1ca3cba167`, which includes
  `@jolearningusa/dsh-github-app`. The catalog index pin for that plugin is
  `f1656fda634efd682088c93f0fed37f9ce3f3ce7`. The person's container loads
  the plugin from the mounted catalog checkout
  (`/opt/agent-os/catalog/repo/catalog/harness-plugins/github-app`).
- **Load.** `docker/platform/dsh-github-app.mjs prepare` runs from the
  entrypoint. When `<DSH_HOME>/agent-os-coding.patch.yml` is present, it adds
  the bundle to the web profile and symlinks the catalog package, the same
  pattern as `dsh-catalog`. A general-only person has no coding patch, so
  the bundle is removed and the Plugins page has no GitHub account (AC-6).
- **Rendered rows.** `userd` writes the `github-app` insert (`id: agent-os`,
  `mode: user`, `owners: ['*']`, public `clientId`) and sets
  `forge-github` `ghCommand` to `/usr/local/bin/gh`. The account key is
  `@jolearningusa/dsh-github-app#agent-os`, title **GitHub App: Agent OS**.
- **Client ID.** `userd` reads `GITHUB_APP_CLIENT_ID` when that variable is
  in its environment. Empty, the documented placeholder, or a value that
  looks like a token falls back to `GITHUB_APP_CLIENT_ID`. No real Client ID
  is stored in this repository. Compose does not pass the variable yet
  (open PR 147 owns `compose.yaml`). Until a real public Client ID is
  rendered, the plugin treats the connection as misconfigured and Git/`gh`
  fail closed.
- **`dsh-dev`.** Real `gh` stays at `/usr/bin/gh`. `/usr/local/bin/gh` is
  the wrapper. `/etc/gitconfig` sets the credential helper. The wrapper
  points `DSH_GITHUB_APP_REAL_GH` at `/usr/bin/gh` so it cannot recurse.
  A missing plugin or grant fails closed with a message to connect on the
  Plugins page.
- **Tests.** `docker/platform/coding.test.mjs`,
  `docker/platform/dsh-github-app.test.mjs`, and
  `tests/test_dsh_docker.py` `DshCodingWorkspaceCw4Test`. A live GitHub
  device login needs a real Client ID, device flow enabled on the App, and
  the App installed on the repositories people may use.

## Rollout and rollback

| Slice | What |
|---|---|
| CW1 | `dsh-dev` image; `kind: coding` in the manifest; `userd` renders LSP, forge-bundle, terminal-bundle rows for coding workspaces |
| CW2 | `/m/workspaces` "New coding workspace" and "Add repository": GitHub picker (one or more repos), clone, root `AGENTS.md`, toolchain detection. As built (no clone): forms, `/workspaces/repo`, `AGENTS.md`, toolchain detection; clone and the GitHub picker stay with CW4 |
| CW3 | Coding specialists in the catalog; guard plugin permission table for coding. As built: three catalog starters, `default: coder` in coding manifests, `coding-guard.mjs` table and decisions; the Cordis guard bundle itself stays in the catalog |
| CW4a | `/m/admin/github`: create the platform's GitHub App with the manifest flow, check device flow, record installations, People allow-list (and optional org-member check); `userd` renders the stored Client ID only for allowed people |
| CW4 | Secrets from memory: model routes and MCP headers via plugin realm; GitHub through the GitHub App connector in `user` mode (llm-agents GA1, GA2, GA4): Plugins page Connect, device flow, credential store |
| CW5 | Move tool execution into sandboxd; DSH image back to slim |
| Later | Dev-server preview links for web apps through the gate |

Rollback: set `kind: general` (or remove the field); `userd` stops rendering
coding rows on the next start; the checkouts stay.

## Open questions

Decided 2026-12-19 by the user: first languages are TypeScript/JavaScript
(Node.js, including web), Python, Rust, C and C++ (CW1). GitHub access uses a
platform GitHub App; the person connects their own GitHub account on the DSH
Plugins page (2026-12-20, later the same day). Dev-server preview links for
web apps (opening e.g. `localhost:5173` in the container through the gate,
behind its login) are deferred to a later slice, after CW5.

1. Should a coding workspace also honour a repo's `opencode.json`,
   `.opencode/agents/*.md` or `.claude/` settings (import as specialists and
   skills)? Proposal: AGENTS.md and `.claude/skills` only at first.
2. Turn on `subagent-oar` so the coder can hand a task to Claude Code, Codex
   or OpenCode when the person has those accounts?
3. ~~GitHub identity~~ Decided 2026-12-20 (later the same day): a person
   connects their own GitHub account on the DSH Plugins page (`user` mode,
   device flow). PRs open under that person's GitHub login. The earlier
   same-day decision that PRs would open as `<app>[bot]` (`broker` mode) is
   superseded. `broker` remains an available connector mode for other hosts.
