# Conversation list (platform slice M2, first part)

Status: Accepted (AC-1 to AC-5 pass in tests; AC-6 needs a server run) · Owner: Claude (thread "Continue multi-user platform slices") ·
Related: [Multi-user agent platform on DSH](dsh-multi-user-platform.md) (layer 1 "The conversation list", slice M2),
[One DSH per person](dsh-per-user.md),
[DSH sandboxes, shared sessions and the security manager](dsh-sandboxes-sharing-security.md) (slice T1)

Date: 2026-12-16.

## Purpose

Give each signed-in person one page that lists all their conversations, at
`https://agent-w.jolearning.com/m/conversations`, without starting their
DSH. This is the first part of slice M2 ("one list of everyone's
conversations"). It reads DSH's own chat logs, which stay the source of truth.

## Scope and non-goals

- In: a log reader for DSH's JSONL session files (raw and zstd), a userd call
  that lists one person's conversations, and a gate page (HTML for browsers,
  JSON for scripts).
- Not yet (later M2/M3 PRs): Postgres index, team view and `visibility`,
  other agents (Hermes, Claude Code) in the list, search, a link to the page
  from inside DSH's sidebar.
- Not possible without a DSH change: opening one conversation directly. DSH's
  web UI has no per-conversation URL, so the page sends people to Agent Cloud,
  where they pick the conversation in the sidebar.

### How it differs from the platform spec

| Platform spec (M2) | This part | Why |
|---|---|---|
| `session-indexer` service writing to Postgres | userd reads the logs on request, cached in memory by file size and mtime | One person's own list needs no database. userd already mounts every person's folder. Postgres comes when the list crosses people (teams, M3) or needs search. |
| `/api/conversations?scope=mine\|team` in a FastAPI gateway | `GET /m/conversations` in the existing access gate, `scope=mine` only | Login is Cloudflare Access through the gate (decided in M1). |

## Interfaces

### Log reader (`docker/platform/sessions.mjs`)

- Layout (from `vendor/dsh/packages/session/session-persistence-jsonl`):
  `<home>/sessions/<project>/<session>/session[.vN].jsonl[.zstd]`. The highest
  `N` in a folder is the current log; older generations are ignored.
- Compressed logs are one zstd frame per append batch. Node's zlib decodes
  only the first frame of a buffer, so the reader splits frames itself
  (`zstdFrameLength`). A torn last frame or line (DSH mid-write, or a crash)
  is dropped, the same recovery DSH does.
- One row per conversation:
  `{id, title, cwd, messages, created_at, updated_at, source: "dsh"}`.
  `title` is the latest `session/title` event, else the first 8 words of the
  first human prompt, else "New conversation". `messages` counts
  `user/message` events whose source is the person (not runtime context or
  tool results). `updated_at` is the log file's mtime. The M2 reader still
  skips subagent logs (`origin: subagent`) so workspace thread counts stay
  parent threads. From W4, `delegation.mjs` lists those sub-agent logs and
  `POST /conversations` nests them under their parent, with each thread's
  specialist name
  ([workspaces spec](dsh-workspaces-specialists.md#w4-implementation-delegation-list-nesting-picker-and-sidebar-icons-2026-12-19)).
- No message text other than the title DSH already shows leaves the reader.

### userd

`POST /conversations {email}` with the bearer `USERD_TOKEN`:

| Answer | When |
|---|---|
| `200 {id, conversations: [...]}` | Newest first, at most 200 |
| `200 {id: null, conversations: []}` | Email not registered yet (never visited) |
| `403 {error: not_invited}` | Outside `PLATFORM_ALLOWED_EMAILS` |
| `400 {error: bad_request}` | Not an email |

The email is in the body so it stays out of URLs and access logs. The call
never touches Docker, so listing does not start or wake anyone's DSH.

### Gate

`GET /m/conversations`, per-person mode only, after the Cloudflare Access
check. (Moved from `/__gate/conversations`, which now answers 308 to it, on
2026-12-19: our pages live under `/m/`, see
[dsh-workspaces-specialists.md](dsh-workspaces-specialists.md#management-ui).) The gate asks userd for the signed-in email's list. A browser
(`Accept: text/html`) gets a page; anything else gets
`{"conversations": [...]}`. From W1 the HTML page groups threads by
workspace and shows each workspace icon
([workspaces spec](dsh-workspaces-specialists.md#w1-implementation-2026-12-19)).
From W4 the page also shows each thread's specialist and nests sub-agent
threads under their parent: each child is the next row, indented, with a
tree mark. The page count is parent conversations.
The page escapes every value and is served with
`Content-Security-Policy: default-src 'none'` plus inline style, `img-src
'self'` for workspace icons, and the one inline script that formats times
in the viewer's time zone.

![The conversation list page, with synthetic data](img/conversation-list.png)

## Boundaries: security, privacy, data

- A person sees only their own list: the gate passes only the Access-verified
  email, and userd reads only that person's home. There is no id or path in
  the URL to edit.
- Read-only: the reader never writes to a home.
- Titles can hold anything a person typed, so the page escapes them (AC-4).

## Failure modes

| Failure | Behavior |
|---|---|
| A log is corrupt | Logged as `sessions: cannot read <file> in <session>` (no content); the previous row is kept, or the conversation is left out |
| A log is mid-write | Its complete lines are used |
| userd down | The gate's "could not start" page |
| Many large logs | First listing reads every log once; later ones only changed logs |

## Acceptance criteria

- AC-1: Raw and multi-frame zstd logs are read in full; a torn last frame or
  line is dropped.
- AC-2: One row per conversation with the latest title, human prompt count,
  newest first; older generations left out; no prompt text in the rows.
  The M2 reader still leaves subagent logs out. W4 nests those logs under
  their parent on `/m/conversations`.
- AC-3: userd answers only the asking person's conversations, never calls
  Docker for it, and applies the allow-list and bearer token.
- AC-4: The gate page needs an Access login, escapes titles and folders, and
  answers JSON to non-browser clients.
- AC-5: Unchanged logs are not re-read; a corrupt log keeps the last good row.
- AC-6 (server): on johome-desktop, the page lists the real conversations of
  a person whose DSH is stopped, and their DSH stays stopped.

## Verification

```sh
node --test docker/platform/conversations.test.mjs   # AC-1 to AC-5
make check
# AC-6, after deploy:
scripts/platform/deploy.sh --host zxd@192.168.12.223 --ref <branch>
# then open https://agent-w.jolearning.com/m/conversations
```

## Rollout and rollback

The [platform rollout](dsh-multi-user-platform.md#immediate-priority-staging-and-personal-conversation-acceptance)
prioritizes the on-server AC-6 check in staging. The synthetic browser and
isolation evidence in [#92](https://github.com/jolearningusa/agent-os/pull/92)
covers the earlier checks. Record the stopped-container and two-identity
results before closing this slice's server acceptance.

Deploy as usual; the gate and userd pick it up on recreate. Rollback is a
revert: nothing is stored, so there is no data to migrate.

## Open questions

1. A link to this page from inside Agent Cloud. Recommended: a small DSH UI
   patch or plugin in the sidebar's brand slot, in its own PR.
2. Opening a conversation directly needs DSH to accept a conversation id in
   the URL. Recommended: ask upstream before patching.
