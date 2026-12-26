# DeepSeek Harness (DSH) specs

All DSH-related work in Agent OS is specified here: the `vendor/dsh`
submodule, `dsh.lock.json` and its schema, DSH runtime and test environments,
DSH adapters, and any script or CLI command that builds, runs, or checks DSH.

For DSH work this directory replaces `docs/design/` and `docs/plans/`. Each
spec holds the behavior, boundaries, acceptance criteria, rollout slices, and
rationale for its feature. Non-DSH work keeps using `docs/design/` and
`docs/plans/` unchanged; the two systems exist side by side.

## Rules

1. Write or update the DSH spec before the code, in the same PR or an earlier
   one.
2. One feature per file, named `dsh-<feature>.md`.
3. Each spec has a status line: `Draft`, `Accepted`, `Implemented`, or
   `Superseded by <link>`. Move to `Implemented` only in the PR that makes its
   acceptance criteria pass.
4. Acceptance criteria use spec-local IDs (`AC-1`, `AC-2`, …). Plan-wide
   `L`/`V` IDs belong to `docs/plans/` and are not defined here.
5. Add every spec to the index below in the same PR.
6. No secrets, real credentials, or real personal data.

The existing [DSH submodule design](../design/dsh-submodule.zh-CN.md) predates
this directory and stays where it is. Later changes to the submodule or lock
are specified here and link to it.

## Spec template

```markdown
# <Feature name>

Status: Draft · Owner: <agent or person> · Related: <links>

## Purpose
## Scope and non-goals
## User flow
## Interfaces (commands, APIs, files, events)
## Boundaries: security, privacy, data
## Failure modes
## Acceptance criteria (AC-1 …)
## Verification (exact commands)
## Rollout and rollback
## Open questions
```

## Index

| Spec | Status |
|---|---|
| [DSH local end-to-end test environment](dsh-local-e2e.md) | Draft (slice 2 implemented) |
| [DSH sandboxes, shared sessions and the security manager](dsh-sandboxes-sharing-security.md) | Draft |
| [DSH in Docker Compose](dsh-docker.md) | Draft |
| [Multi-user agent platform on DSH](dsh-multi-user-platform.md) | Draft |
| [Deploy DSH to a home server](dsh-server-deploy.md) | Draft |
| [One DSH per person (platform slice M1)](dsh-per-user.md) | Implemented |
| [Conversation list (platform slice M2, first part)](dsh-conversation-list.md) | Accepted |
| [Staging copy of the platform, deployed by GitHub](dsh-staging.md) | Accepted |
| [Workspaces, specialists and the plugin catalog](dsh-workspaces-specialists.md) | Draft (W0 + W5 overlay + W1 + W2 workspace skills + W3 specialists + W4 delegation + W6 layered memory) |
| [Coding workspaces (OpenCode-style coding environment)](dsh-coding-workspace.md) | Draft (CW1: dev image, coding manifest, coding bundles patch, image choice; CW2 without clone: coding forms, AGENTS.md, toolchain detection; CW3: coder/planner/reviewer catalog specialists, guard permission table; CW4 connector: GitHub App, Plugins page Connect; clone/picker and CW4a admin page still open) |
| [Custom coding image: a person chooses the Docker image their Agent Cloud starts from](dsh-coding-image.md) | Draft (CI1 contract check at save and start; CI3 stale restart) |
| [DSH status: show whether a person's Agent Cloud is running](dsh-status.md) | Draft |
| [Our own login: Google, Tailscale and a user database](dsh-login.md) | Draft |
| [Public Google sign-in over Tailscale Funnel, without Cloudflare](dsh-public-login.md) | Draft (P1–P4 code) |
| [Bring your own compute: a person's DSH on their own devserver](dsh-byoc.md) | Draft (BY1: node state, custom-image contract, Needs upgrade guard) |
