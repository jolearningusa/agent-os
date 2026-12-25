# Patches to vendor/dsh

Current base: DSH `dsh-v0.3.0-rc.4` (patches regenerated for it on
2026-12-19).

`docker/dsh/Dockerfile` applies every `*.patch` here with `git apply`, in
name order, before DSH's build. `vendor/dsh` itself stays the unmodified
upstream pin. When a DSH bump changes the patched lines, the image build fails
at `git apply`; regenerate the patch against the new pin.

| Patch | What it changes |
| --- | --- |
| `0001-agent-cloud-brand.patch` | `packages/client/ui-brand-official` fills DSH's brand slots with Agent Cloud in every build profile: the Josephine Learning Studio emblem in the sidebar (`sidebar.brand.mark`) and the empty-chat hero (`conversation.hero.brand.mark`), and "Agent Cloud" as the sidebar name (`sidebar.brand.name`). The emblem is an inline 112 px WebP, so no asset route is needed. |
| `0002-agent-cloud-catalog.patch` | Applies after 0001. `ui-brand-official` adds the **Skills, MCP & plugins** sidebar entry (above DSH's plugin entry) whose main panel frames the gate's `/m/catalog?embed=1`; `ui-plugin-manager` renames DSH's **Plugins** entry and page to **Harness plugins** (English; Chinese "Harness 插件"). Spec: `docs/dsh_specs/dsh-workspaces-specialists.md` (Management UI, Catalog in the sidebar). |
| `0003-agent-cloud-menu.patch` | Applies after 0002. `ui-brand-official` adds one **Agent Cloud** sidebar entry whose main panel frames the gate's `/m/?embed=1`. Spec: `docs/dsh_specs/dsh-workspaces-specialists.md` (Management UI, W1). |
| `0004-agent-cloud-w4.patch` | Applies after 0003. Filters DSH's preset menu by the current workspace, shows each workspace's manifest icon in the sidebar, and adds host routes `GET /agent-os/workspaces` and `GET /agent-os/workspace-icon`. Spec: `docs/dsh_specs/dsh-workspaces-specialists.md` (W4). |
| `0005-agent-cloud-account.patch` | `ui-settings-account`'s account menu (bottom of the sidebar) no longer offers DSH's DeepSeek-account **Sign in** (models come from the platform). It reads the gate's `GET /m/api/me` and shows the signed-in person's name and email instead, plus **Sign out** when the gate gives a sign-out URL (public entrance, login G2). A DeepSeek account that is already signed in keeps DSH's own label and sign-out. Spec: `docs/dsh_specs/dsh-login.md`. |
| `0006-agent-cloud-workspace-root.patch` | `host/directory-picker-browse` (the sidebar's new/open folder dialog) reads `DSH_DIRECTORY_PICKER_ROOT`, set to `/workspace` in the image: the dialog opens there, and listing or creating a folder outside it is refused, also through a symlink. Unset keeps DSH's own behavior (start at the home directory). Spec: `docs/dsh_specs/dsh-per-user.md` (Where workspaces live). |
| `0007-agent-cloud-frame-theme.patch` | Applies after 0003. The two sidebar panels that frame the gate's pages share `AgentCloudFrame`, which names Agent Cloud's current theme in the `agent_cloud_theme` cookie so the framed page uses the same colors. Spec: `docs/dsh_specs/dsh-workspaces-specialists.md` (Framed page colors). |

Regenerate 0001 after editing the package in `vendor/dsh` (for 0002, apply
0001 first and diff only 0002's files against that):

```
cd vendor/dsh
git add -N packages/client/ui-brand-official
git diff --binary > ../../docker/dsh/patches/0001-agent-cloud-brand.patch
git reset -q && git checkout -q . && git clean -fdq packages/client/ui-brand-official
```
