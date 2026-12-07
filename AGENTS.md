# Agent OS engineering guide

## Source of truth

- Product and architecture direction:
  `docs/research/agent-os-landscape.md` until superseded by accepted design
  documents.
- Feature specifications: `docs/specs/` (index in `docs/specs/README.md`).
  Each working feature has a spec there or is listed in that index with its
  design document.
- Repository usage: `docs/repository-manual.zh-CN.md`.
- Development and pull-request process: `docs/development-workflow.md`.
- Executable checks: repository-root build configuration and CI workflows as
  they are added.

When documentation and implementation disagree, reconcile them in the same
change. For intentional product, architecture, API, privacy, or persistent-data
changes, update the design first and then implement it.

## Architecture boundaries

- Keep project-owned interfaces around runtimes, models, tools, policy,
  privacy, retrieval, memory, telemetry, evaluation, and persistence.
- Treat external harnesses as replaceable adapters, not as the public contract
  of Agent OS.
- Keep private user data behind the Privacy Gateway and Token Vault. Models
  receive the minimum necessary data and opaque references where possible.
- The model may propose actions; trusted policy and fulfillment code must
  authorize and execute side effects.
- Enforce retrieval authorization before content enters agent context.
- Keep production self-improvement offline and gated by held-out evaluation,
  security checks, human review, staged deployment, and rollback.
- Never place secrets or real personal data in source, fixtures, prompts,
  transcripts, logs, or evaluation datasets.

## Workflow

Use trunk-based development. `main` is the only long-lived branch and must
remain releasable.

1. Fetch `origin/main` and fast-forward a clean local `main`. Before writing a
   new PR, check open PRs for file ownership and dependencies. Prioritize
   pending reviews that block the task. Read `docs/agent-self-improvement.zh-CN.md`
   first, and record any mistake there before continuing.
2. Create one short-lived branch from that verified revision, using
   `feature/*`, `fix/*`, `hotfix/*`, `refactor/*`, `test/*`, `docs/*`, or
   `chore/*`. Honor an explicitly assigned session branch name.
3. Keep one cohesive product or engineering intent per branch and pull
   request. Group the design, implementation, tests, and related fixes for one
   verifiable outcome. Use small commits within the PR and split large work
   at independently verifiable boundaries.
4. For behavior, contract, architecture, privacy, or persistent-data changes,
   update the relevant design and engineering documentation before code.
   A new feature, command, test environment, or contract starts with a spec
   in `docs/specs/` and an index entry, then a design document only if the
   rationale needs one. Specs own behavior and acceptance, designs own
   rationale, plans own order; link rather than restate (see
   `docs/specs/README.md`).
5. Add tests at the lowest useful layer, including failure, authorization,
   privacy, retry, and rollback paths relevant to the change.
6. Use targeted checks during development. Run all repository checks locally before pushing. Do not skip, mute, or
   weaken checks to make a change pass.
7. Before every push, check whether the branch PR has already merged. Never
   push onto merged history; restart remaining work on a fresh branch from
   updated `main`. Fetch and rebase on latest `origin/main`, rerun affected
   checks, then push and open a labeled Draft PR using the repository template.
8. Resolve review conversations and CI failures. Mark the PR ready only after
   required checks are green.
9. Squash-merge only with current user authorization, or under the standing
   cross-agent review authorization in
   `docs/agent-collaboration.zh-CN.md` (an agent never merges its own PR).
   Never push or force-push directly to `main`, and never merge a failing PR.
10. After merge, fast-forward local `main` and delete the merged topic branch.

Do not open a second implementation PR for a later dependent task while the
current PR remains open. Independent tasks may proceed from current main in
parallel when files, contracts, and migration order are disjoint. This rule
controls scheduling where older collaboration instructions require serial
delivery.

## Pull requests

- Prefer Draft PRs while work or validation is incomplete. Resolve routine
  findings in the original PR. Use formal reports for execution, authorization,
  privacy and persistence boundaries or high-severity findings. Document the
  owner and target slice for deferred nonblocking findings.
- Use a clear title and include scope, design decisions, privacy/security
  impact, tests run, operational impact, and rollback notes.
- Apply labels matching the content, such as `enhancement`, `bug`,
  `documentation`, `security`, `privacy`, and the implementation language.
- Include dated user requests and followed instructions in Prompt history;
  omit secrets and personal data, marking any necessary redaction.
- Keep commits focused and reviewable; the final integration method is squash
  merge.
- Do not merge automatically unless the user explicitly authorizes it.

## Definition of done

- Documentation, implementation, configuration, and examples agree.
- Formatting, lint, types, unit tests, integration tests, and builds relevant
  to the change pass without ignored failures.
- New behavior has deterministic regression coverage and meaningful negative
  cases.
- Privacy, authorization, tenant isolation, secret handling, logging, and
  fulfillment boundaries are tested when affected.
- Persistent changes include compatible migration and rollback plans.
- Telemetry is content-free by default and does not expose secrets or PII.
- The PR is focused, labeled, reviewable, and green in CI.

## Concurrent sessions

Each session owns its files. Do not overlap files changed by another open PR;
wait for it to merge if ownership cannot be separated. Never stack dependent
PRs. Normally begin the next task after merge, main synchronization, and cleanup;
truly independent delivery requires an explicit user request and disjoint files.
