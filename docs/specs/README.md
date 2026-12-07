# Feature specifications

This directory is the single index of feature specifications for Agent OS. A
spec states what a feature does, its interfaces and boundaries, and how anyone
can verify it. Read the spec before changing a feature; update it in the same
PR when behavior changes.

## One owner per fact

Specs, designs, and plans must not restate each other. Each kind of fact has
exactly one home; the other documents link to it.

| Fact | Owner | Others |
|---|---|---|
| What the feature does: scope, interfaces, boundaries, failure behavior, acceptance criteria, verification commands | Spec (`docs/specs/`) | Link the spec |
| Why: alternatives, trade-offs, threat analysis, engineering internals | Design (`docs/design/`), only when the spec's short rationale is not enough | Link the design |
| When and in what order: milestones, PR slicing, dependencies across features | Plan (`docs/plans/`) | Link the plan |
| Review findings and verification results | `docs/reviews/`, `docs/evidence/` | Link them |

Order of work for a new feature: spec, then a design document if needed, then
code. A plan milestone that covers the feature lists the spec's criteria by
reference (`dsh-local-e2e.md` AC-2) instead of copying them.

Acceptance IDs: plan-wide `L`/`V` IDs stay defined only in `docs/plans/`, as
`scripts/check_docs.py` enforces. Spec criteria use spec-local `AC-n` IDs. If
a plan ID and a spec criterion describe the same check, the spec says which
plan ID it satisfies; the check is not written twice.

Features delivered before this directory existed are specified by their design
documents, listed below. They stay where they are so existing links keep
working. When one of those features changes materially, move its behavior
contract into a spec and trim the design document to rationale.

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

Review status (draft, accepted) is whatever each design document states; this
index only records whether code for the feature is on `main`.

| Feature | Design document | Code on `main` |
|---|---|---|
| Local harness configuration contract | [local-harness-config](../design/local-harness-config.zh-CN.md) | Yes |
| Context event contract | [local-harness-events](../design/local-harness-events.zh-CN.md) | Yes |
| Repository document checks | [document-checks](../design/document-checks.zh-CN.md) | Yes |
| Hermes probe preflight | [hermes-probe-preflight](../design/hermes-probe-preflight.zh-CN.md) | Yes |
| Hermes probe runtime | [hermes-probe-runtime](../design/hermes-probe-runtime.zh-CN.md) | Yes |
| Hermes sandbox probe | [hermes-sandbox-probe](../design/hermes-sandbox-probe.zh-CN.md) | Yes |
| Hermes mock session | [hermes-mock-session](../design/hermes-mock-session.zh-CN.md) | Yes |
| `harness doctor` | [local-harness-doctor](../design/local-harness-doctor.zh-CN.md) | Yes |
| `harness install` | [local-harness-install](../design/local-harness-install.zh-CN.md) | Yes |
| Startup check | [local-harness-startup-check](../design/local-harness-startup-check.zh-CN.md) | Yes |
| DSH submodule and lock | [dsh-submodule](../design/dsh-submodule.zh-CN.md) | Source reference only |
| Medical agent | [medical-agent](../design/medical-agent.zh-CN.md) | No (design only) |
