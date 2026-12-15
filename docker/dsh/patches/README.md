# Patches to vendor/dsh

`docker/dsh/Dockerfile` applies every `*.patch` here with `git apply`, in
name order, before DSH's build. `vendor/dsh` itself stays the unmodified
upstream pin. When a DSH bump changes the patched lines, the image build fails
at `git apply`; regenerate the patch against the new pin.

| Patch | What it changes |
| --- | --- |
| `0001-agent-cloud-brand.patch` | `packages/client/ui-brand-official` fills DSH's brand slots with Agent Cloud in every build profile: the Josephine Learning Studio emblem in the sidebar (`sidebar.brand.mark`) and the empty-chat hero (`conversation.hero.brand.mark`), and "Agent Cloud" as the sidebar name (`sidebar.brand.name`). The emblem is an inline 112 px WebP, so no asset route is needed. |

Regenerate after editing the package in `vendor/dsh`:

```
cd vendor/dsh
git add -N packages/client/ui-brand-official
git diff --binary > ../../docker/dsh/patches/0001-agent-cloud-brand.patch
git reset -q && git checkout -q . && git clean -fdq packages/client/ui-brand-official
```
