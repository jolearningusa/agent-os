# Agent OS engineering guide

## Source of truth

- Product and architecture direction:
  `docs/research/agent-os-landscape.md` until superseded by accepted design
  documents.
- DeepSeek Harness (DSH) work: `docs/dsh_specs/`. Everything related to DSH
  (`vendor/dsh`, `dsh.lock.json`, DSH runtime, test environments, adapters,
  and scripts) is specified there instead of `docs/design/` and
  `docs/plans/`. All other work keeps using design and plan documents.
- Repository usage: `docs/repository-manual.zh-CN.md`.
- Development and pull-request process: `docs/development-workflow.md`.
- Executable checks: repository-root build configuration and CI workflows as
  they are added.

When documentation and implementation disagree, reconcile them in the same
change. For intentional product, architecture, API, privacy, or persistent-data
changes, update the design first and then implement it.

## Shared skills

- `llm-agents/` is the `jolearningusa/llm-agents` submodule. Its
  `shared/skills/` holds repo-agnostic agent skills (for example
  `spec-writer` for design specs). Initialize it with
  `git submodule update --init llm-agents`; checks and CI do not need it.
- Shared skills load like this repo's own: each one has a committed link
  `.claude/skills/<name>` into the submodule, and the SessionStart hook in
  `.claude/settings.json` initializes the submodule when it is missing.
  If `llm-agents/shared/skills/` is still empty (another agent, or the hook
  could not fetch), run the init command above before a task a shared skill
  may cover, then read the skill from there. If it cannot be fetched, say so
  and continue without the skill.
- When a shared skill is added or removed in llm-agents, run
  `python3 scripts/link_shared_skills.py` after bumping the submodule pin and
  commit the link change in the same PR; `make check` fails on a missing or
  stale link when the submodule is present.
- Before a task a shared skill covers, read that skill's `SKILL.md` and follow
  its steps: knowledge gathering, the procedure, a session log, and the
  self-learning pass when due. Logs and learnings are committed to llm-agents,
  not here.
- Knowledge specific to this repo lives in `docs/skill-knowledge/<skill>.md`;
  update it here when a session needed a source that is missing.
- This repo's own skills stay in `.claude/skills/`. Bump the submodule pin in
  its own PR after the llm-agents change merges.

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
   For DSH-related changes, write or update the spec in `docs/dsh_specs/`
   instead (see its README).
5. Add tests at the lowest useful layer, including failure, authorization,
   privacy, retry, and rollback paths relevant to the change. Unit tests live
   in `tests/`. Integration tests for a process, CLI, authorization, privacy,
   persistence, or side-effect boundary go in `tests/integration/`. Both are
   stdlib `unittest` and both run inside `make check`.
6. Run `make check` locally and fix every failure before pushing or opening
   the pull request. GitHub Actions is the second run of that same command,
   not the place to discover failures. Do not skip, mute, or weaken checks,
   and do not add a Ruff per-file ignore to make a change pass. Tooling and
   how to read the coverage report are in `docs/design/quality-gate.md`.
   While iterating on a change, run only the affected test module or file,
   and loop the whole `make check` or a flaky test only when you have a
   reason to (for example, after a failure you cannot explain). Do not
   repeat a passing suite several times to look for an intermittent
   failure: if a test fails once and passes on the rerun, report it with the
   run and the failing assertion, and fix or file it, instead of retrying
   until it passes.
   - Node tests: `node --test docker/platform/coding.test.mjs`, or
     `node --test --test-name-pattern="DR10" docker/access-gate/gate.test.mjs`
     for one test. `docker/platform/platform.test.mjs` contains a single
     15 s cache wait, so it is the only slow Node file; it is already run
     in parallel with the others by the Python suite (`tests/test_platform_services.py`).
   - Python tests: `python -m unittest tests.test_dsh_docker tests.test_access_gate`
     for the modules you touched. To run the whole Python suite faster, split
     the modules into a few `python -m unittest` processes in parallel (one
     process per group of module names, each a single `subprocess`/shell job,
     not a serial loop), then rerun only the modules that failed. Never pass
     the same output files (`coverage.json`, `htmlcov/`) to parallel runs.
   - A test that starts a Node server on an ephemeral port and signs in
     through the fake authd (`loginHeaders` / `startTailnetGate`) can fail
     with 403 or 501 when the machine is loaded: run it alone before
     suspecting your change.
7. Before every push, check whether the branch PR has already merged. Never
   push onto merged history; restart remaining work on a fresh branch from
   updated `main`. Fetch and rebase on latest `origin/main`, run `make check`
   again, then push and open a labeled Draft PR using the repository template.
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
  findings in the original PR. Post every review as comments on the PR under
  review; never open a separate review-report PR or add `docs/reviews/` files
  for it. Reviews of execution, authorization, privacy and persistence
  boundaries or high-severity findings use the same full format in the PR
  comment. Document the owner and target slice for deferred nonblocking findings.
- Use a clear title and include scope, design decisions, privacy/security
  impact, tests run, operational impact, and rollback notes.
- Open the description with a plain-language Summary a human can read in a
  minute: what the PR is about, then what changed, one line per file or area.
- Include an Evidence section with the actual output of the CLI commands that
  show the change working (and failing before the fix, for bug fixes). Paste
  the `make check` coverage total and the changed-line coverage result, trimmed
  to the relevant lines, not just "tests pass". Label author-reported or unrun
  evidence as such. Review-report PRs show the commands they reran.
- A PR that changes anything a person sees in the web UI (icons, logos, names,
  layout, pages) must show web screenshots of the running app with the change,
  not only CLI output or test results. Take them with the headless browser
  (Playwright) against the built app; if the app cannot be built where the
  agent runs, say so, mark the PR Draft, and add the screenshots once someone
  runs it.
- Apply labels matching the content, such as `enhancement`, `bug`,
  `documentation`, `security`, `privacy`, and the implementation language.
- Include dated user requests and followed instructions in Prompt history;
  omit secrets and personal data, marking any necessary redaction.
- Keep commits focused and reviewable; the final integration method is squash
  merge.
- Do not merge automatically unless the user explicitly authorizes it.

## Definition of done

- Documentation, implementation, configuration, and examples agree.
- `make check` passes locally before push. That run includes Ruff lint, unit
  tests, integration tests, and changed-line coverage for `scripts/`. The
  GitHub Actions job `checks` runs the same command again. Repo-wide
  formatting and static types are not in this command yet; see
  `docs/design/quality-gate.md`.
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
