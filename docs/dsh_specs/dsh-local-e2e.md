# DSH local end-to-end test environment

Status: Draft · Owner: unassigned · Related:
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
| Node.js | `>=24.9.0` | `dsh.lock.json` `upstream_runtime` |
| pnpm | Version from DSH `package.json` `packageManager`, via Corepack | DSH lockfile |
| Browser | Chromium from the Playwright version already in DSH `pnpm-lock.yaml` | No new Agent OS dependency |
| Disk | Private run root under `.local/harness-lab/dsh-e2e/` (gitignored) | This spec |

## User flow

```text
prepare ──> up ──> chat in browser (manual)  ──> down
                └─> smoke (automated browser) ─┘
```

1. `prepare` verifies the submodule commit and lock hashes, then installs and
   builds DSH. This is the only step that needs the package registry.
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

Added as subcommands of the existing `./scripts/harness` CLI:

```sh
./scripts/harness dsh-e2e prepare
./scripts/harness dsh-e2e up [--run <id>] [--port <n>] [--model-mode mock|real]
./scripts/harness dsh-e2e status [--run <id>]
./scripts/harness dsh-e2e smoke [--run <id>] [--scenario <name>...]
./scripts/harness dsh-e2e down [--run <id>] [--purge]
```

- Each command prints exactly one JSON object on stdout, matching the
  existing `doctor` output style; diagnostics go to stderr.
- `--port` defaults to `0` (OS-assigned). An occupied explicit port fails.
- A second `up` for a running run returns the existing status; a concurrent
  `up` for the same run fails, matching the lifecycle locking in the open
  local-harness lifecycle work.
- `down` keeps the run directory unless `--purge` is given.

### Processes

| Process | Command (inside `vendor/dsh`) | Bind |
|---|---|---|
| Mock model | `pnpm run mock:llm --port 0 --api-key mock-key --sequence <script> --repeat-last` | `127.0.0.1` |
| DSH web | `pnpm dsh --profile web --host 127.0.0.1 --port <n> --no-open` | `127.0.0.1` |

The mock server prints a JSONL `ready` record with its `/v1` base URL; `up`
passes it to DSH as `DEEPSEEK_BASE_URL` with `DEEPSEEK_API_KEY=mock-key`.
`mock-key` is a fixed synthetic value, not a secret.

### Run directory

```text
.local/harness-lab/dsh-e2e/<run-id>/   (mode 0700, created under umask 077)
  home/        DSH_HOME for this run only (profiles, sessions, settings)
  workspace/   working directory given to DSH; the only place tools may write
  logs/        mock JSONL records and process stderr
  state.json   run id, PIDs, ports, DSH commit, start time
  evidence.json  smoke results (content-free)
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
| AC-1 | UI reachable | none | `GET /` on the printed URL returns 200; a request with a foreign `Host` header to `/api` is rejected. |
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
| Stale `state.json` from a crash | `status` reports `stale`; `up` reclaims it only after confirming the recorded ports are closed. |

## Verification

```sh
git submodule update --init vendor/dsh
./scripts/harness dsh-e2e prepare
./scripts/harness dsh-e2e up --run local-check
./scripts/harness dsh-e2e smoke --run local-check
./scripts/harness dsh-e2e down --run local-check
make check
```

Unit tests cover argument parsing, run-directory permissions, state handling,
lock contention, port conflict, and cleanup on failed start using fake child
processes. One integration test runs the real mock server and DSH web profile
where Node and built artifacts are available, and skips with a stated reason
otherwise.

## Rollout and rollback

1. This spec (Draft) and the `docs/dsh_specs/` directory.
2. `prepare` and `up`/`status`/`down` with mock mode and AC-1, AC-5, AC-6.
   Starts after the open lifecycle PR that owns `scripts/harness_cli.py`
   merges, so files do not overlap.
3. Browser `smoke` with AC-2 to AC-4 and evidence output.
4. `real` mode.

Rollback: `down --purge`, then revert the PR. No persistent Agent OS data is
created outside `.local/`.

## Relation to Hermes plans and designs

- **Plan.** The Hermes plan
  ([local-harness-deliveries](../plans/local-harness-deliveries.zh-CN.md))
  orders the Hermes track L0a → L5 and does not cover DSH. This environment
  is a separate DSH track with its own slices (see "Rollout"). It shares
  `scripts/harness_cli.py` with that plan's L1 work, so it is scheduled after
  the open lifecycle PR, never in parallel with it.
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
