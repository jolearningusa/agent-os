# DSH local end-to-end test environment

Status: Draft (slice 2 implemented) · Owner: unassigned · Related:
[DSH submodule design](../design/dsh-submodule.zh-CN.md) (follow-up L-dsh-3),
[development workflow](../development-workflow.md)

## Purpose

Give a developer one repeatable way to bring up DeepSeek Harness (DSH) on a
local machine, talk to it through its web chat UI, and run a small automated
end-to-end smoke against it. The default run needs no provider key and no
network after preparation, so it is deterministic and safe for CI-like use.

This is the first runtime slice for DSH in Agent OS. It proves the pinned fork
builds, boots, serves chat, executes a tool, and shuts down cleanly. It does
not yet put DSH behind Agent OS interfaces.

## Scope and non-goals

In scope:

- Prepare the pinned `vendor/dsh` checkout (Node, pnpm install, build).
- Start an isolated environment: a scripted mock model server plus the DSH web
  profile, both bound to `127.0.0.1`.
- Activate the environment through the DSH web chat interface, manually or by
  an automated browser smoke.
- Report status, collect content-free evidence, and stop everything.

Non-goals for this slice:

- No Agent OS adapter (`AgentRuntime`) over DSH; that is L-dsh-2.
- No changes to DSH source. Any needed change is recorded in `dsh.lock.json`
  `patches` and gets its own review.
- No remote, LAN, or TLS exposure. No multi-user use.
- No real provider traffic by default (see "Model modes").
- No starting the environment from a chat message (see "Open questions").

## Prerequisites

| Item | Requirement | Source |
|---|---|---|
| Submodule | `vendor/dsh` at the commit in `dsh.lock.json` | `git submodule update --init vendor/dsh` |
| Python | 3.11+ standard library only | Runs `scripts/dsh_e2e.py`; no Agent OS venv needed |
| Node.js | `>=24.22.3` | `dsh.lock.json` `upstream_runtime` |
| pnpm | Version from DSH `package.json` `packageManager`, via Corepack | DSH lockfile |
| Browser | Chromium from the Playwright version already in DSH `pnpm-lock.yaml` | No new Agent OS dependency |
| Network (prepare only) | npm registry and `cdn.sheetjs.com` (DSH pins `xlsx` from that CDN) | DSH lockfile |
| Disk | Private run root under `.local/harness-lab/dsh-e2e/` (gitignored) | This spec |

## User flow

```text
prepare ──> up ──> chat in browser (manual)  ──> down
                └─> smoke (automated browser) ─┘
```

1. `prepare` verifies the submodule commit and lock hashes, then runs
   `pnpm install --frozen-lockfile` and `pnpm run build:artifacts` in `vendor/dsh`
   with `CI=true`. DSH's postinstall git-hook installer refuses to run inside
   a submodule checkout, and `CI=true` is its supported skip. This is the
   only step that needs the network. Output goes to
   `.local/harness-lab/dsh-e2e/prepare.log`. `build:artifacts` emits every
   runtime artifact but skips DSH's aggregate type checks, which need more
   memory than a typical laptop build should use.
2. `up` creates a run directory, starts the mock model server, starts
   `dsh --profile web` against it, waits for both to be healthy, and prints
   the Web UI URL.
3. The developer opens the URL and chats. With the default script the model
   answers with fixed text, so the full UI, session, and persistence path is
   exercised without a key.
4. `smoke` drives the same Web UI in headless Chromium and checks the
   scenarios below against the real files and processes.
5. `down` stops both processes and verifies the port is closed.

## Interfaces

### Commands

Entry point `./scripts/dsh-e2e` (implementation `scripts/dsh_e2e.py`). It is
standalone so it does not touch `scripts/harness_cli.py`, which the open
lifecycle PR owns; it may later become `./scripts/harness dsh-e2e`.

```sh
./scripts/dsh-e2e prepare [--skip-install]
./scripts/dsh-e2e up [--run <id>] [--port <n>] [--model-mode mock|real]
./scripts/dsh-e2e status [--run <id>]
./scripts/dsh-e2e smoke [--run <id>]
./scripts/dsh-e2e down [--run <id>] [--purge]
```

- `--run` defaults to `default`; ids are lowercase letters, digits and `-`.
- Each command prints exactly one JSON object on stdout with `status`
  `pass` or `fail`, and a `code` and `stage` on failure. Process output goes
  to log files in the run directory, never to stdout.
- `--port` defaults to a free port chosen at start. An occupied explicit port fails.
- A second `up` for a running run returns the existing status; a concurrent
  `up` for the same run fails (`start_in_progress`).
- `down` signals a recorded process group only if that PID still has the
  start time recorded at `up`, so a reused PID is never signalled.
- `down` keeps the run directory unless `--purge` is given.

### Processes

| Process | Command (inside `vendor/dsh`) | Bind |
|---|---|---|
| Mock model | `node --import tsx packages/test-support/llm-mock-server/src/bin.ts --host 127.0.0.1 --port <m> --api-key mock-key --sequence success --repeat-last` | `127.0.0.1` |
| DSH web | `node apps/cli/lib/bin.js --profile web --host 127.0.0.1 --port <n> --no-open`, run from `workspace/` | `127.0.0.1` |

DSH prints its access URL, `http://127.0.0.1:<n>/?token=<per-run token>`, at
startup. `up` waits for that line, then reports the URL in its JSON output and
stores it in `state.json` (mode 0600). The token grants access to this run's
Web UI only; it is never written to evidence, and `down` and `status` for a
stopped run omit it.

DSH web runs the built CLI with `workspace/` as its working directory, so the
agent's tools start there rather than in `vendor/dsh`. `up` passes the mock
URL to DSH as `DEEPSEEK_BASE_URL=http://127.0.0.1:<m>/v1` with
`DEEPSEEK_API_KEY=mock-key`.
`mock-key` is a fixed synthetic value, not a secret.

### Run directory

```text
.local/harness-lab/dsh-e2e/<run-id>/   (mode 0700, created under umask 077)
  home/        DSH_HOME for this run only (profiles, sessions, settings)
  workspace/   working directory given to DSH; the only place tools may write
  logs/        mock JSONL records and process stderr
  state.json   run id, PIDs and start times, ports, DSH commit, ~/.dsh fingerprint
  evidence.json  smoke results (content-free)
  last-state.json  state of the last stopped run (after down without --purge)
```

`DSH_HOME` always points into the run directory, so a run never reads or
writes the developer's own `~/.dsh`.

### Model modes

| Mode | Default | Model | Key | Use |
|---|---|---|---|---|
| `mock` | Yes | `llm-mock-server` with a scripted FIFO | `mock-key` | Smoke, CI-like runs, UI work |
| `real` | No | DeepSeek API | `DEEPSEEK_API_KEY` from the caller's environment | Manual quality checks |

`real` mode requires the key to already be set in the environment. The CLI
never prompts for it, never writes it to the run directory, and never prints
it. A recorded-transcript mode using `llm-replay` is a later extension.

## Smoke scenarios

Each scenario restarts the mock script so request counts are exact. Checks
read files and processes directly; the agent's own text is never the only
proof.

| ID | Scenario | Mock script | Pass condition |
|---|---|---|---|
| AC-1 | UI reachable and fenced | none | `GET /` without the access token is rejected (401); the printed token URL is accepted and sets a session cookie; `GET /` with that cookie returns 200; `/api/` with a foreign `Host` header is rejected (403). |
| AC-2 | Chat round trip | `success` | Message sent through the chat box; the fixed success text renders; the mock logged exactly one request; one session file exists under `home/`. |
| AC-3 | Tool execution | `tool_call_success` (tool `write`, synthetic path and content), then `success` | The file exists in `workspace/` with byte-exact content; every pre-existing file in `workspace/` is byte-identical; nothing outside `workspace/` changed. |
| AC-4 | Provider fault recovery | `partial_disconnect`, then `success` | The final answer renders; the discarded partial text is not in the final message; the mock logged two requests. |
| AC-5 | Clean shutdown | none | After `down`, both ports refuse connections, both PIDs are gone, and `status` reports `stopped`. |
| AC-6 | Isolation | none | No file under the developer's `~/.dsh` changed during the run; every bind address is `127.0.0.1`. |

If DSH asks for tool approval in AC-3, the smoke approves only that one call
through the UI and records that it did. It never switches the run to a
"never ask" policy.

## Boundaries: security, privacy, data

- Loopback only. Wildcard hosts are rejected by DSH and by the CLI.
- Synthetic inputs only. Chat messages, file names, and tool arguments in the
  smoke are fixed fixtures with no personal data.
- Evidence is content-free: scenario IDs, pass/fail, counts, durations, ports,
  DSH commit, and SHA-256 hashes. No prompts, replies, or file contents.
- Tool writes are confined to `workspace/` by the DSH working directory and
  checked by AC-3. DSH's own sandbox is not treated as a security boundary
  (DSH `SAFETY.md`); this environment is for synthetic data only.
- `.local/` stays gitignored. Nothing from a run is committed except reviewed
  evidence copied to `docs/evidence/`.

## Failure modes

| Failure | Behavior |
|---|---|
| Submodule commit or lock hash mismatch | `prepare` and `up` fail before running anything. |
| Node or pnpm missing or too old | `prepare` fails with the required version. |
| Build artifacts missing | `up` fails and points to `prepare`; it never builds or downloads. |
| Mock or DSH not healthy within the timeout | `up` stops whatever it started and fails with the stage name. |
| Port in use | `up` fails; no partial run is left running. |
| `real` mode without a key | `up` fails before starting processes. |
| Smoke scenario fails | Exit code non-zero; evidence records the failing stage; processes are left for inspection until `down`. |
| Stale `state.json` from a crash | `status` reports `stale` when only part of the run is alive; `up` refuses until `down`. If nothing recorded is alive or listening, `status` reports `stopped` and `up` starts fresh. |

## Verification

```sh
git submodule update --init vendor/dsh
./scripts/dsh-e2e prepare
./scripts/dsh-e2e up --run local-check
./scripts/dsh-e2e smoke --run local-check
./scripts/dsh-e2e down --run local-check
make check
```

Unit tests cover argument parsing, run-directory permissions, state handling,
lock contention, port conflict, and cleanup on failed start using fake child
processes (`tests/test_dsh_e2e.py`, no Node needed). The real DSH run above
is the integration check; it needs Node and a completed `prepare`.

`smoke` in this slice checks AC-1 and AC-6 over HTTP and the filesystem, and
`down` checks AC-5. AC-2 to AC-4 need the browser driver from slice 3.

## Rollout and rollback

1. This spec (Draft) and the `docs/dsh_specs/` directory.
2. Implemented: standalone `./scripts/dsh-e2e` with `prepare`, `up`,
   `status`, `smoke` (AC-1, AC-6), `down` (AC-5), mock and `real` modes.
3. Browser `smoke` with AC-2 to AC-4.
4. Optional: fold into `./scripts/harness dsh-e2e` after the lifecycle PR
   merges.

Rollback: `down --purge`, then revert the PR. No persistent Agent OS data is
created outside `.local/`.

## Relation to Hermes plans and designs

- **Plan.** The Hermes plan
  ([local-harness-deliveries](../plans/local-harness-deliveries.zh-CN.md))
  orders the Hermes track L0a → L5 and does not cover DSH. This environment
  is a separate DSH track with its own slices (see "Rollout"). It shares
  nothing with that plan's L1 work: it uses its own entry point and does not
  modify `scripts/harness_cli.py`.
- **Plan criteria not claimed here.** L10–L14 are Hermes instance criteria and
  L43 is the security bar for the Agent OS Context Inspector page. The DSH Web
  UI is a vendor page, not that viewer, so this spec does not claim L43; it
  only checks loopback binding and the `/api` Host fence (AC-1, AC-6). Any
  Agent OS page that later embeds or proxies DSH must meet L43.
- **Design.** This spec supersedes the one-line L-dsh-3 follow-up in the
  [DSH submodule design](../design/dsh-submodule.zh-CN.md); that document keeps
  the submodule rationale. DSH work is specified in `docs/dsh_specs/`, so no
  separate design or plan document is created for it.

## Open questions

1. **Chat-activated environments.** Should a later slice let a user start or
   stop this environment from a chat (for example, an Agent OS chat asking
   "bring up the DSH test env")? That turns a model proposal into a local
   side effect, so it must go through trusted policy and fulfillment code,
   not the model directly. Proposed answer: defer until the Agent OS web
   console exists, and expose only `up`, `status`, `smoke`, and `down` as
   approved fulfillment actions.
2. Should `smoke` run in repository CI? It needs Node and a DSH build, which
   the current Python-only CI does not have. Proposed answer: local first;
   add a separate optional CI job later.
3. Should the default DSH web profile be used as-is, or should a run supply a
   `--patch` overlay that pins the model, permission preset, and enabled
   tools? An overlay gives more stable scenarios but must stay in sync with
   the pinned DSH commit.
