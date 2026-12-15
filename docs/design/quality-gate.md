# Python quality gate

Run `make check` on the machine that has the change, and fix every failure
before `git push` or opening the pull request. GitHub is the second run.

The [Checks workflow](../../.github/workflows/checks.yml) runs that same
command on every pull request, on every push to `main`, and on manual
dispatch. The job name is `checks`.

The active ruleset `must PR first then merge main` (id 23524840) requires a
pull request and blocks force-push and branch deletion. Read on 2026-12-14,
it does not require the `checks` status. A maintainer who can edit rulesets
adds a required status check with context `checks`. Until that setting is on,
a red Actions run does not by itself block the merge button. Do not use that
gap as a reason to push a failing tree.

## Tests

Add tests in the same change as the behavior.

- **Unit tests** cover one behavior at the lowest layer, with fakes, and without
  network access. They live in `tests/test_*.py` and use the stdlib `unittest`.
- **Integration tests** cover a boundary: a subprocess, a CLI, a temporary git
  repository, authorization, privacy, persistence, or another side effect. Put
  new integration tests in `tests/integration/`. Discovery is recursive, so
  `python -m unittest discover -s tests -v` runs them with the unit tests. Run
  only that layer with `python -m unittest discover -s tests/integration -v`.
- Boundary tests that already live in `tests/test_*.py` stay there.
- Real model, browser, and deploy checks stay outside `make check`. This gate
  is offline. When a change needs one of those checks, name it in the PR and
  mark it unrun if it was not run. A visible web UI change still needs
  screenshots of the running app.

Include a failing check for a bug fix, then the same check passing after the fix.

## Tools

Install both requirement files into the configuration-check environment.
Versions are pinned for CPython 3.13 on macOS arm64 and Linux x86_64:

```sh
python -m pip install --require-hashes --only-binary=:all: \
  -r requirements-config.txt -r requirements-quality.txt
```

| Tool | Version | Role |
| --- | --- | --- |
| [Ruff](https://docs.astral.sh/ruff/) | 0.17.7 | Lint and format. Config: [pyproject.toml](../../pyproject.toml). |
| [Coverage.py](https://coverage.readthedocs.io/) | 7.18.0 | Line and branch report for `scripts/`, plus the changed-line gate. |

Ruff's enforced rules are pinned to E4, E7, E9, and F. That is the historical
default set. Newer Ruff releases add more rules; turning those on is a
separate change. The per-file ignores in `pyproject.toml` are legacy
exceptions. `tests/test_python_gate.py` fails if that table gains a file.

Formatter settings are single quotes, four-space indents, and a 100-column
line length. `make check` runs `ruff format --check` on Python files **added**
in the diff. It does not reformat existing files. `make format-check` reports
the files that still differ; formatting them is a separate change so it does
not land inside a functional edit.

## How to read coverage

`make check` prints a table, writes `coverage.json`, and writes
`htmlcov/index.html`. Those outputs are gitignored.

- The table columns are statements, missed statements, and percent. With branch
  measurement on, a partial branch is listed under Missing.
- Open `htmlcov/index.html` in a browser. Lines that did not run are marked.
  Use this view to see which branch or statement a test never reached.
- After the table, the gate prints either `PASS: changed-line coverage` or
  `path:line: changed line not covered`.
- The gate looks at lines under `scripts/` that differ from the base
  (`origin/main` by default; override with `make check BASE=...`). Rebase onto
  that base before pushing so the diff is only this branch.
- A changed line fails when no test executed the statement that contains it.
  Coverage.py sometimes records only the first line of an unexecuted block; the
  gate still fails a later line in that statement.
- A comment that sits outside any changed statement does not fail.
- A changed line that adds `# pragma: no cover` fails. Do not use that marker
  to land untested code.
- A new module that no test imports fails. Tests that only spawn a script still
  count: Coverage.py is configured to measure those child processes.

`make coverage` reprints the table and refreshes the HTML report.

## Commands

```sh
make check
make lint
make format
make format-check
make coverage
```

`make format` rewrites `scripts/` and `tests/`. Run it on purpose, and do not
mix that rewrite with unrelated behavior.

Targeted runs during development:

```sh
python -m unittest discover -s tests -p 'test_python_gate.py' -v
python -m unittest discover -s tests/integration -v
python -m ruff check scripts tests
python -m coverage report -m --include='scripts/the_module.py'
```

## Not in this gate

- Repo-wide formatting. Existing files predate Ruff.
- Ruff rule families beyond E4, E7, E9, and F, including import sorting and
  rules newer Ruff releases enable by default. Turning them on touches files
  other open work already edits.
- Static types. The tree is not annotated, so a type checker is a later slice.
- A single repository-wide coverage percentage. Changed lines are the landing
  rule. A global percentage can hide an untested edit inside a large covered
  tree, and it shifts when an optional tool such as Node is absent.

## Do not weaken the gate

Do not delete a test, skip a path, or add a per-file Ruff ignore to make a
pull request pass. Fix the behavior or the test. The CI job installs the
pinned requirements and runs `make check PYTHON=python BASE=origin/main`.
