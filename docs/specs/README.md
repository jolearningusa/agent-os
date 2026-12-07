# Feature specifications

This directory is the single index of feature specifications for Agent OS. A
spec states what a feature does, its interfaces and boundaries, and how anyone
can verify it. Read the spec before changing a feature; update it in the same
PR when behavior changes.

## How specs relate to other documents

| Directory | Purpose |
|---|---|
| `docs/specs/` | Behavior contract for one feature: scope, interfaces, acceptance criteria, verification commands, status. |
| `docs/design/` | Rationale and engineering detail behind a decision. A spec may link one. |
| `docs/plans/` | Milestones, slicing, and acceptance IDs across features. |
| `docs/reviews/` | Review reports and responses for specific PRs. |
| `docs/evidence/` | Machine-readable verification results. |

Features delivered before this directory existed are specified by their design
documents, listed below. They stay where they are so existing links keep
working. When one of those features changes materially, add a spec here and
link the design document from it.

## Rules

1. Every new product-visible feature, CLI command, test environment, or
   contract starts with a spec in this directory before implementation.
2. One feature per file, named `<feature>.md` (or `<feature>.zh-CN.md`).
3. Each spec has a status line: `Draft`, `Accepted`, `Implemented`, or
   `Superseded by <link>`. Move to `Implemented` only in the PR that makes the
   acceptance criteria pass.
4. Add every new spec to the index below in the same PR.
5. Acceptance criteria use local IDs such as `AC-1`. Do not reuse the
   plan-wide `L`/`V` acceptance IDs defined in `docs/plans/`.
6. Specs contain no secrets, real personal data, or real credentials.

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

### Specs

| Spec | Status |
|---|---|
| [DSH local end-to-end test environment](dsh-local-e2e.md) | Draft |

### Features specified by design documents

| Feature | Design document | Status |
|---|---|---|
| Local harness configuration contract | [local-harness-config](../design/local-harness-config.zh-CN.md) | Implemented |
| Context event contract | [local-harness-events](../design/local-harness-events.zh-CN.md) | Implemented |
| Repository document checks | [document-checks](../design/document-checks.zh-CN.md) | Implemented |
| Hermes probe preflight | [hermes-probe-preflight](../design/hermes-probe-preflight.zh-CN.md) | Implemented |
| Hermes probe runtime | [hermes-probe-runtime](../design/hermes-probe-runtime.zh-CN.md) | Implemented |
| Hermes sandbox probe | [hermes-sandbox-probe](../design/hermes-sandbox-probe.zh-CN.md) | Implemented |
| Hermes mock session | [hermes-mock-session](../design/hermes-mock-session.zh-CN.md) | Implemented |
| `harness doctor` | [local-harness-doctor](../design/local-harness-doctor.zh-CN.md) | Implemented |
| `harness install` | [local-harness-install](../design/local-harness-install.zh-CN.md) | Implemented |
| Startup check | [local-harness-startup-check](../design/local-harness-startup-check.zh-CN.md) | Implemented |
| DSH submodule and lock | [dsh-submodule](../design/dsh-submodule.zh-CN.md) | Implemented (source reference only) |
| Medical agent | [medical-agent](../design/medical-agent.zh-CN.md) | Design under review |
