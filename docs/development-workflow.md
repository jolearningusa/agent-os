# Trunk-Based Development Workflow

For a Chinese repository onboarding guide, see
[Agent OS repository manual](repository-manual.zh-CN.md).

## Goals

Agent OS uses trunk-based development. `main` is the only long-lived branch
and must always be buildable, testable, and releasable. Do not create a
`develop`, `staging`, or long-lived release branch.

```text
main ──┬──────────────── squash merge ────────────────>
       └─ feature/privacy-gateway ─ commits ─ Draft PR
                                      |          |
                                 local checks   CI
```

This workflow keeps integration continuous, limits merge conflicts, makes
rollback straightforward, and prevents an unreviewed branch from becoming an
alternative source of truth.

## Standard workflow

1. Start from the latest verified `origin/main`.
2. Create a short-lived branch with an intent-based prefix:
   - `feature/*` for new behavior;
   - `fix/*` for defects;
   - `hotfix/*` for urgent production defects;
   - `refactor/*` for behavior-preserving structural work;
   - `test/*` for test-only work;
   - `docs/*` for documentation-only work;
   - `chore/*` for maintenance and dependency work.

   An explicitly assigned session branch takes priority.
3. Keep the branch small enough to merge within one or two working days when
   practical.
4. Use feature flags, additive APIs, and compatible migrations to split large
   capabilities into releasable slices.
5. Run all relevant local checks and inspect the resulting diff.
6. Immediately before each push, inspect the branch PR state. If merged,
   never reuse that branch: fetch and fast-forward clean local `main`, then
   create a fresh short-lived branch for remaining work. Otherwise fetch and
   rebase onto latest `origin/main` and rerun affected checks.
7. Push the topic branch and open a Draft PR against `main`.
8. Apply content-based labels and complete `.github/pull_request_template.md`,
   including dated Prompt history and the instructions followed.
9. Fix CI and review findings on the same branch. Do not open replacement PRs
   to bypass failing checks or unresolved review.
10. When CI is green and review is complete, mark the PR ready and squash-merge
    it with explicit authorization.
11. Confirm the merge before deleting branches. Let GitHub auto-delete the
    remote head when configured; otherwise delete it only after confirmation.
    Fetch and fast-forward local `main`, then delete the local topic branch.
    Only then start the next task.

Never commit feature work directly on `main`. Urgent fixes still use a short
`hotfix/*` branch and the same PR and CI path. Do not force-push `main` or
rewrite shared history.

## One task, one PR

Each PR delivers one verifiable outcome. Keep design, implementation, tests,
and related fixes together. Use small commits so reviewers can follow each
step. Resolve routine findings in the original PR. Record an owner and target
slice when deferring a nonblocking finding. Changes involving execution,
authorization, privacy, persistent data, or high-severity findings still
require a formal review report.

Separate dependent outcomes into successive PRs from updated main. Independent
tasks may proceed in parallel from verified main when their files, contracts,
and migration order are disjoint. Check open PRs for ownership or dependencies
before branching. This scheduling rule takes precedence over older serial
instructions in the collaboration guide.

Run targeted checks during development and the full local gate before pushing.
Once CI passes and the existing ready conditions are met, publish the handoff
with the checked-in helper. Supply the reviewed head SHA and a file with the
validation results and review scope.

```sh
./scripts/handoff-pr 123 <head-sha> agent_2 /path/to/handoff.md
```

The helper checks the PR head and CI, marks ready, and publishes the existing
review label and handoff comment. The other agent still reviews and merges
under the existing authorization.

## Design before implementation

Update documentation before implementation when a change affects:

- product-visible behavior;
- public APIs or tool contracts;
- agent/runtime ownership or orchestration;
- authentication, authorization, privacy, or tenant isolation;
- memory, RAG, search, evaluation, or self-learning behavior;
- persistent schemas, migrations, or retention;
- side effects and fulfillment;
- deployment topology or operational controls.

The design should state behavior, boundaries, data flow, threat assumptions,
failure modes, compatibility, rollout, and what is out of scope. The
engineering section should identify modules, interfaces, storage, migrations,
tests, observability, and rollback.

Typos and explanatory wording that do not change a promise or contract do not
require a new design document. They still must not leave documentation and
implementation in conflict.

## Commits and branch hygiene

- Keep each commit focused, understandable, and testable where practical.
- Do not mix generated artifacts or broad formatting changes with functional
  edits unless required by the change.
- Preserve unrelated local changes and never discard another contributor's
  work to obtain a clean diff.
- Rebase topic branches; do not merge `main` into them merely to resolve
  routine drift.
- Never commit credentials, tokens, production data, personal information,
  local environment files, or unredacted traces.

For a confirmed bug, prefer a deterministic regression test that fails before
the fix and passes afterward. Keep the proof visible in the PR history or PR
description even though the final merge is squashed.

## Local validation

`make check` is the landing gate. Run it locally and fix every failure before
`git push` or opening the pull request. GitHub Actions job `checks` runs the
same command on the pull request and on pushes to `main`; that is the second
run. Do not push a tree that fails locally in order to see what CI says.

The command currently covers:

- Ruff lint on `scripts/` and `tests/`;
- Ruff format on Python files added in the branch;
- documentation, configuration, and event-contract checks;
- unit tests and integration tests (`tests/integration/`) under Coverage.py;
- changed-line coverage for `scripts/`;
- Python bytecode compilation.

Details, the HTML coverage report, and what is not gated yet (repo-wide
format, static types) are in [the quality gate](design/quality-gate.md).

Do not skip tests because the change appears small. User-visible critical
paths, authorization boundaries, privacy transformations, tool approvals, and
fulfillment side effects require an integration test in addition to unit tests.

## Pull-request requirements

Open PRs as Drafts until implementation and required validation are complete.
Every PR description should include:

- a plain-language Summary first: what the PR is about and what changed, one
  line per file or area, readable by a human in about a minute;
- an Evidence section with real CLI output (trimmed to the relevant lines),
  including the local `make check` coverage total and changed-line coverage
  result, or web screenshots showing the change working, and for bug fixes the
  same check failing before the fix; mark author-reported or unrun evidence; a
  PR that changes the web UI must include screenshots of the running app
  showing the change;
- purpose and bounded scope;
- design or architecture links;
- important implementation decisions;
- privacy and security impact;
- persistent-data or migration impact;
- tests and checks run;
- deployment, compatibility, and rollback notes;
- known limitations or deferred work;
- Prompt history: dated quotations of the user requests leading to the PR and
  the applicable instructions followed. Redact secrets and personal data and
  mark redactions rather than copying sensitive conversation content.

Use labels that match the actual change, including combinations such as:

- `enhancement`, `bug`, `documentation`, `refactor`, or `dependencies`;
- `security` or `privacy` when those boundaries change;
- relevant language or platform labels.

Required CI must be green, branches must be current, and review conversations
must be resolved before merge. Use squash merge so `main` retains a linear,
intent-oriented history.

## Recommended repository protection

In repository Pull Requests settings, enable only squash merging and enable
automatic deletion of merged head branches. These are requirements to verify,
not a claim that settings have already been applied.

Configure a ruleset for `main` that:

- requires a pull request before merging;
- requires relevant status checks;
- requires branches to be up to date;
- requires conversation resolution;
- blocks force pushes and branch deletion;
- requires linear history;
- allows squash merge as the normal merge strategy;
- deletes merged head branches automatically.

Select required check names only after the corresponding CI jobs exist and
have run. Do not copy required check names from another repository. See
[the Chinese Git workflow](git-workflow.md) for the current validation boundary.

CI runners should not hold production credentials by default. Production
deployment should use a separate protected environment, exact commit SHA,
least-privilege credentials, and explicit approval where appropriate.

## Definition of done

A change is done when:

- its documentation, code, configuration, and examples agree;
- `make check` passed locally before push, and the GitHub Actions `checks`
  job passed again;
- new behavior has deterministic tests at the lowest useful layer;
- affected failure, privacy, authorization, and rollback paths are covered;
- migrations are compatible and have a rollback or recovery plan;
- telemetry remains content-free by default;
- secrets and personal data are absent from code, fixtures, logs, and PR text;
- the focused PR is labeled, reviewed, and green;
- merge and deployment occur only through the authorized workflow.
