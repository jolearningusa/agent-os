# DSH status: show whether a person's Agent Cloud is running

Status: Draft · Owner: agent (thread "show the status of the dsh") ·
Related: [One DSH per person](dsh-per-user.md) (`userd` start, idle stop, status pages),
[Conversation list](dsh-conversation-list.md) (`/m/conversations`, never starts DSH),
[Workspaces, specialists and the plugin catalog](dsh-workspaces-specialists.md) (`/m/workspaces`),
[Custom coding image](dsh-coding-image.md) (image applies at the next start),
[Bring your own compute](dsh-byoc.md) (node host states)

Date: 2026-12-24. Design only: no implementation code in this change.
Code this feature extends: `docker/platform/userd.mjs` (`state`, `whois`,
`imageFor`), `docker/access-gate/gate.mjs` (`manageIndex`,
`conversationsPage`, `workspacesPage`, `statusPage`).

## Purpose

A person cannot see, on the management pages, whether their DSH is running,
starting, stopped, or failed. Status appears only when they open Agent Cloud
and it is not ready: **Starting your workspace…**, **The server is busy**,
**Your workspace could not start**, **Lost connection to your workspace**,
**Your device is offline**, or **Needs upgrade**.

The user asked on 2026-12-24 to write a spec for showing DSH status, and
whether it already shows on each workspace or session.

It does not. `/m/workspaces` shows thread counts. `/m/conversations` shows
last-active times. Neither page shows container or turn state. One person
still has **one** DSH container for every workspace, so repeating a fake
per-workspace DSH badge would be wrong.

## What already exists

| Surface | What it shows today | Starts DSH? |
|---|---|---|
| Open Agent Cloud (`/`) | Gate status pages when `POST /ensure` is not `ready` | Yes |
| `/m/` | Cards for the management pages. No DSH status. Does not call `userd` | No |
| `/m/workspaces` | Per workspace: title, thread count, specialist, skills, plugins. Image card | No |
| `/m/conversations` | Per session: title, specialist, folder, messages, last active | No |
| `/m/admin/users` | Invite/role **Status**, not DSH | No |
| `userd` `GET /users` | Every person: `state`, image, `last_activity`. Bearer only; not a person page | Inspects Docker; does not start |
| Inside DSH | Live chat UI for the open session | Already running |

`userd.state(id)` already returns, for a platform container: `ready`,
`starting`, `stopped`, `failed`, or `stale`. For a node host it returns
`ready`, `offline`, or `needs_upgrade`. Listing pages never call `ensure`,
so they can read that state without waking a stopped DSH. `whois(email)`
returns the person's id, or `null` when they never opened Agent Cloud, and
never registers anyone.

There is still no true "this session is running a turn" signal. Home writes
and an open browser tab are only proxies
([custom coding image](dsh-coding-image.md) restart discussion).

## Scope and non-goals

In scope:

- A read-only DSH status for the signed-in person.
- Show it once on `/m/`, `/m/workspaces`, and `/m/conversations`.
- Map `userd` states to short labels a person can read.
- Keep listing pages from starting DSH.
- Node hosts show their own state, never a platform container.

Out of scope:

- A different DSH status on each workspace card. Workspaces share one
  container.
- Claiming a session row is "running a task" from log mtime alone.
- Admin view of everyone else's DSH (that stays `GET /users`).
- Restart, stop, or image change from the status badge. Those stay later
  slices of the coding-image spec.
- Changing DSH's own in-chat UI.
- Putting the badge on `/m/specialists` or `/m/catalog` in the first slice.

## Options

| Option | What the person sees | Why |
|---|---|---|
| A. Status only when opening Agent Cloud | Today's start/fail pages | Already built. Hidden while they are on `/m/` pages. |
| B. One DSH badge on `/m/` pages | Running / Starting / Stopped / Failed, plus image | Matches one container per person. Listing stays cheap. |
| C. Badge on every workspace and session row | Same DSH state copied onto each card | Looks like each workspace has its own DSH. Misleading. |
| D. Parse session logs for an open turn | "Working" on a conversation | No stable event for that today. Easy to lie. |

**Recommendation: B**, with session rows keeping **Last active** only.
A later slice may add a real turn flag if DSH exposes one.

## User flow

1. The person opens `/m/`, `/m/workspaces`, or `/m/conversations`.
2. The page shows one **Agent Cloud** status line: for example
   **Running**, **Stopped**, **Starting**, or **Could not start**.
3. The line also shows the image the container is on, or the image the next
   start will use if it is stopped.
4. Opening the page does not start a stopped DSH.
5. **Open Agent Cloud** still starts it if needed, with the existing
   **Starting your workspace…** page.

```mermaid
sequenceDiagram
  participant Person
  participant Gate as access-gate
  participant Userd as userd
  Person->>Gate: GET /m/workspaces
  Gate->>Userd: POST /whois then POST /status
  Userd->>Userd: state(id), no ensure
  Userd-->>Gate: {state, image, next_image, host}
  Gate-->>Person: status badge, workspaces unchanged
  Person->>Gate: Open Agent Cloud
  Gate->>Userd: POST /ensure
  Userd-->>Gate: starting or ready
```

## Components

The gate asks `userd` for status. `userd` inspects Docker or the node
record. The person's browser never talks to Docker.

```mermaid
flowchart LR
  subgraph browser["Person's browser"]
    Pages["/m/ pages"]
  end
  subgraph platform["Platform host"]
    Gate["access-gate"]
    Userd["userd"]
    Ctr["dsh-id"]
  end
  Pages --> Gate
  Gate --> Userd
  Userd --> Ctr
```

## Interfaces

### `userd` `POST /status`

Bearer `USERD_TOKEN`. Gate only. Body `{email}`, the same pattern as
`POST /conversations` and `POST /whois`, so the address stays out of the
URL. Never starts, stops, or replaces a container. Never registers a
person. Missing bearer: `401 unauthorized`. Bad email: `400 bad_request`.
Not invited: `403 not_invited`.

Success `200`:

```json
{
  "id": "u…",
  "state": "ready",
  "image": "agent-os-dsh-dev:local",
  "next_image": "agent-os-dsh-dev:local",
  "host": "platform",
  "started_at": "2026-12-24T20:00:00.000Z",
  "last_activity": "2026-12-24T20:10:00.000Z"
}
```

When `whois` has no id yet: `200` with `id: null`, `state: "stopped"`,
`image: null`, `next_image` the slim default, `host: "platform"`.

`state` is the same value `state(id)` already returns. `image` is the
running container's `agent-os.image` label, or the node's reported image,
or `null` when stopped. `next_image` is `imageFor(id)` so a stopped person
still sees which image the next start will use. `host` is `platform` or
the node id. `last_activity` is the last `POST /users/:id/activity` time,
or `null`.

`GET /users` stays the admin/debug list of every person. The new route is
the one the person's pages use, scoped to the signed-in email from the
gate.

### Labels

| `state` | Label on `/m/` | Notes |
|---|---|---|
| `ready` | Running | Container healthy and browser secret present, or node online |
| `starting` | Starting | Includes Docker `restarting` |
| `stopped` | Stopped | No container, or exited cleanly. Next visit starts it |
| `failed` | Could not start | Unhealthy, or crashed in the last 60 s |
| `stale` | Restart needed | Running, but address settings changed |
| `capacity_full` | not used here | Status read does not start, so it cannot hit the cap |
| `offline` | Device offline | Node host |
| `needs_upgrade` | Needs upgrade | Node host |

`last_activity` may be shown as **Last browser activity** when present. It
is not a turn flag.

### Pages

| Page | Placement |
|---|---|
| `/m/` | Under the header, one line |
| `/m/workspaces` | Under the header, above the Image card |
| `/m/conversations` | Under the header. Session rows stay as they are |

JSON `GET` of those pages includes the same `status` object. `/m/` JSON is
not served today; HTML is enough there.

The badge is text plus a short state word. Color is extra, not the only
signal. Values are HTML-escaped. If `userd` is down, `/m/` still renders
its cards and the badge says **Status unavailable**. Conversations and
workspaces keep their existing failed page only when the list call itself
fails.

## States

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> Starting: person opens Agent Cloud
  Starting --> Running: healthy and secret present
  Starting --> Failed: crash or unhealthy
  Running --> Stopped: idle 30 min
  Running --> RestartNeeded: address settings changed
  Failed --> Starting: later visit after 60 s
  RestartNeeded --> Starting: next visit replaces container
```

Status reads do not move this machine. Only `ensure`, idle reap, deploy,
or a crash does.

## Limits

| Item | Value | Error |
|---|---|---|
| Status inspect timeout | 5 s | page still renders; badge says **Status unavailable** |
| Listing starts DSH | never | none |
| Other person's status | refused | gate never sends another email |
| Status body | email only | `400 bad_request` |

## Errors

| Code | When | What the person sees |
|---|---|---|
| `bad_request` | Missing or malformed email | gate logs; badge **Status unavailable** |
| `not_invited` | Address not on the allow-list | existing **No access yet** page |
| `unauthorized` | Missing bearer on `userd` | gate logs; badge **Status unavailable** |
| `status_unavailable` | Inspect timeout or `userd` down | **Status unavailable**. `/m/` cards still work |

Docker inspect text never reaches the browser.

## Boundaries: security, privacy, data

- Only the signed-in person's status. The gate uses the session email;
  the browser never names another person.
- Status read does not start DSH, so a conversations or workspaces visit
  still cannot wake a stopped container.
- No session content, titles, or prompts in the status object.
- Logs: person id, state, timings. No image secrets. No email in the
  `userd` URL.
- Node hosts: report node state; never invent a platform `dsh-<id>` status.
- CSRF: the badge is a GET of existing pages. No new form.

## Data, cleanup and rollback

No new stored data. Status is read from Docker, the node record, the
registry, and the in-memory activity map. Rollback is revert the slice.

## Failure modes

| Failure | Behaviour |
|---|---|
| DSH stopped | Badge **Stopped**. Page still lists workspaces and conversations |
| DSH starting because the person just opened Agent Cloud in another tab | Badge **Starting** |
| `userd` down | `/m/` badge **Status unavailable**. Conversations and workspaces keep today's failed page if their list call fails |
| Node offline | Badge **Device offline** |
| Person never opened Agent Cloud | Badge **Stopped**, next image is the automatic default. No registry row is created |

## Acceptance criteria

- **AC-1** `/m/workspaces` and `/m/conversations` do not show a DSH status
  today; after this slice they show one person-level badge. `/m/` shows
  the same badge.
- **AC-2** A stopped DSH shows **Stopped**. Opening `/m/conversations` does
  not create or start `dsh-<id>`.
- **AC-3** A healthy DSH shows **Running** and the image it is on.
- **AC-4** A start in progress shows **Starting**.
- **AC-5** A recent crash or unhealthy container shows **Could not start**.
- **AC-6** A node host shows **Device offline** or **Needs upgrade** and
  never a platform container state.
- **AC-7** Another signed-in person cannot read this person's status.
- **AC-8** Workspace cards still show thread counts only. Session rows still
  show last active, not a fake "task running" flag.
- **AC-9** Browser evidence is a screenshot of the badge on `/m/workspaces`
  for Running and for Stopped.
- **AC-10** A person who never opened Agent Cloud sees **Stopped**, and
  `POST /status` does not write `registry.json`.

## Acceptance mapping

| ID | How it is verified |
|---|---|
| AC-1 | Gate HTML tests for `/m/`, `/m/workspaces`, `/m/conversations` |
| AC-2 | `userd` test: `POST /status` with no container; Docker create/start spies stay at 0. Gate test: conversations GET does not call `/ensure` |
| AC-3 | `userd` test with a healthy fake container and secret |
| AC-4 | `userd` test while `starting` has the id |
| AC-5 | `userd` test: unhealthy, and recent non-zero exit |
| AC-6 | `userd` test with a node record offline and needs_upgrade |
| AC-7 | Gate test: signed-in email is the only one sent to `POST /status` |
| AC-8 | Existing conversations and workspaces HTML still has Last active and thread counts; no per-row DSH state |
| AC-9 | Playwright screenshots in the implementation PR |
| AC-10 | `userd` test: unknown email, `id: null`, registry file unchanged |

## Verification

```bash
make check
node --test docker/platform/platform.test.mjs docker/access-gate/gate.test.mjs
# Stop the person's container, open /m/workspaces, confirm Stopped and
# that docker ps has no dsh-<id>. Open Agent Cloud, return to /m/, confirm
# Running. Screenshot both.
```

## Rollout and rollback

| Slice | What |
|---|---|
| ST1 | `POST /status`, gate badge on `/m/`, `/m/workspaces`, `/m/conversations`. No start on read. |
| Later | Real turn flag if DSH exposes one. Restart from the badge, tied to the coding-image Restart now slice. |

```mermaid
flowchart TD
  ST1["ST1: POST /status and /m/ badge"]
  Later["Later: turn flag or Restart now"]
  ST1 --> Later
```

Rollback: revert the slice. No stored data.

## Open questions

1. Should the badge also appear inside DSH's sidebar? Proposal: no for ST1.
   DSH already shows the live session; the gap is the `/m/` pages.
2. Show **Last browser activity** next to the badge? Proposal: yes, as a
   time, labelled so it is not read as "task running".
3. Repeat the same badge on every workspace card? Proposal: no. One DSH
   per person.
