# Custom coding image: a person chooses the Docker image their Agent Cloud starts from

Status: Draft · Owner: agent (thread "choose customized coding docker image") ·
Related: [Coding workspaces](dsh-coding-workspace.md) (`dsh-dev`, CW1 image choice),
[One DSH per person](dsh-per-user.md) (`userd` starts `dsh-<id>`),
[Bring your own compute](dsh-byoc.md) (custom-image contract labels; a node host is a different feature)

Date: 2026-12-24. Design only: no implementation code in this change.

## Purpose

A coding workspace today starts from one stack-wide image, `dsh-dev`: DSH plus
`git`, `gh`, and the first language toolchains. People who need another
runtime, an internal CLI, or a pinned compiler have no supported way to put
that into their Agent Cloud container.

This spec lets a signed-in person choose the container image their next
platform DSH starts from: leave it automatic, pick the platform coding image,
or name a custom image they built from the Agent OS DSH base. The container
still runs on the platform host, with the same mounts, limits and network as
today. Running DSH on the person's own machine stays
[BYOC](dsh-byoc.md).

The user asked on 2026-12-24: "can you do spec to allow user to choose
customized coding docker image".

## What already shipped (PR 164)

PR 164 (`50fc3de`, 2026-12-24) landed a first picker before this spec:

- `/m/workspaces` has an **Image** card: preset select (coding image and
  default), a custom reference field, and **Use automatic image**.
- `userd` stores the choice in `registry.json` as `users[email].image` and
  exposes `GET`/`POST /users/:id/image`.
- Precedence is chosen image, then `dsh-dev` when the person has a coding
  workspace, then the slim image. The change applies at the next start.
- The reference is validated as a Docker image name. `userd` only checks that
  the image is present on the host at save (`image_missing`); it does not
  inspect labels, does not pull, and does not refuse an image that is not
  derived from the DSH base.

PR 164's review corrections (DR1–DR11) landed in a follow-up PR: the catalog
admin token is no longer bound into custom images, a ready node host keeps
its `n_…` id through the gate, save refuses an image not on the host and
answers `503 docker_unavailable` when Docker cannot be asked, a failed
container is replaced after an image switch, the Image card marks the
current option and posts each field from its own form, a revoked device can
be replaced, a damaged `nodes.json` keeps the last good state while `userd`
runs and stops `userd` at startup (as a damaged `registry.json` does), and
the contract `ARG`s no longer split the shared build cache.

That picker is the UI this spec keeps. CI1 (contract check on save and
start) and CI3 (deploy restarts only containers on the image they were
started from) close the contract and deploy gaps below. CI2 (the coding
`git`/`gh` probe, gate error pages for start failures, node-host card) is
still open: until it lands, a save checks the labels but not the coding
tools, and a start that fails its check still shows the generic failure page.

## Scope and non-goals

In scope:

- Per-person image choice for the platform container `dsh-<id>`.
- Automatic default: coding workspace → `USERD_IMAGE_DEV` (`dsh-dev`), else
  `USERD_IMAGE` (slim).
- A custom image that meets the DSH custom-image contract (same labels as
  BYOC) and, when the person has a coding workspace, has `git` and `gh`.
- Inspecting the image on the platform host before start. No pull from a
  registry in the first remaining slice.
- Clear errors on `/m/workspaces` when the image is missing, below the
  contract floor, or fails to start.
- Deploy: restart a person's container only when **their** effective image
  id changed.

Out of scope:

- Building or pushing the custom image. The person (or an operator) builds
  it and loads it onto the platform host (`docker load` or a local tag).
- Pulling an arbitrary public image because someone typed its name.
- Per-workspace images. One person still has one DSH container.
- Changing a running container in place. A new image waits for the next
  start. An explicit "Restart now" is a later slice.
- BYOC: a node host keeps its own image; this spec never starts `dsh-<id>`
  for that person.
- Privileged containers, extra host mounts, added capabilities, or a
  person-supplied `docker run` line. `userd` still owns `HostConfig`.
- An in-browser Dockerfile editor or a platform image registry UI.

## Options

| Option | What the person does | Why not / why |
|---|---|---|
| A. Admin allow-list only | Pick from images an operator published | Safe, but every extra toolchain waits on an operator. |
| B. Type any image name; `userd` pulls and starts it | Paste `ubuntu:24.04` or a private tag | `userd` holds the Docker socket. An arbitrary image with the person's home mounted is a host compromise path. |
| C. Custom image, contract-checked, already on the host | Build `FROM` `dsh-dev`, load it, pick the tag | Matches BYOC's contract. `userd` still owns mounts and limits. Operator loads the image, so the socket never pulls from the internet on a person's say-so. |
| D. Person uploads a Dockerfile; platform builds | Paste a Dockerfile | Build isolation, cache, and supply chain are a separate product. Later. |

**Recommendation: C**, with the two platform presets from A (slim and
`dsh-dev`) always available. Allow-listed registry pull can follow once CI
publishes signed DSH images (BYOC prerequisite). D stays later.

## User flow

1. The person builds a custom image on a machine with Docker, from the
   platform coding image (or the slim image if they have no coding
   workspace):

   ```dockerfile
   FROM agent-os-dsh-dev:local
   USER root
   RUN apt-get update && apt-get install -y --no-install-recommends <packages> \
    && rm -rf /var/lib/apt/lists/*
   USER node
   ```

   The derived image keeps the base entrypoint, health check, port 3080,
   `DSH_HOME=/data/dsh-home`, `/workspace`, and the contract labels.
2. An operator loads that image onto the platform host and tags it with the
   name the person will type (for example `alice-dsh-coding:1`).
3. The person opens `/m/workspaces`, reads which image the next start will
   use, and either picks a preset or enters the custom reference, then
   **Save image**. **Use automatic image** clears the choice.
4. If Agent Cloud is running, it keeps the old image until it stops (idle,
   deploy of **that** image, or a later Restart). The next start uses the
   saved choice.
5. If the image is missing, below the contract floor, or not a DSH image,
   `/m/workspaces` shows a fixed error and the previous choice stays.
6. At the next start `userd` checks the chosen image again (present on the
   host, contract labels, floor) before it creates the container. A saved
   image that was deleted since is refused with `image_missing`; nothing
   falls back to the automatic image.

```mermaid
sequenceDiagram
  participant Person
  participant Gate as access-gate
  participant Userd as userd
  participant Docker as Docker engine
  Person->>Gate: POST /m/workspaces action=image
  Gate->>Userd: POST /users/:id/image {image}
  Userd->>Userd: imageReference()
  Userd->>Docker: image inspect
  alt missing, bad labels, or below floor
    Userd-->>Gate: 400 image_missing / image_not_dsh / image_needs_upgrade
    Gate-->>Person: fixed error, choice unchanged
  else accepted
    Userd-->>Gate: 200 {image, chosen, default, coding}
    Gate-->>Person: Image card shows the new choice
  end
  Person->>Gate: later visit, container stopped
  Gate->>Userd: POST /ensure
  Userd->>Docker: image inspect and contract check (CI1)
  Userd->>Docker: create dsh-id from imageFor(id)
  Userd->>Docker: coding probe git and gh when needed (CI2)
```

## Components

`userd` is the only process that talks to Docker. The gate never sees the
socket. The person's container never gets the socket, extra mounts, or
added capabilities, whichever image it started from.

```mermaid
flowchart LR
  subgraph browser["Person's browser"]
    UI["/m/workspaces Image card"]
  end
  subgraph platform["Platform host"]
    Gate["access-gate"]
    Userd["userd"]
    Sock["Docker socket"]
    Slim["slim DSH image"]
    Dev["dsh-dev coding image"]
    Custom["custom image loaded on the host"]
    Ctr["dsh-id"]
  end
  UI --> Gate
  Gate --> Userd
  Userd --> Sock
  Sock --> Slim
  Sock --> Dev
  Sock --> Custom
  Userd --> Ctr
```

## Interfaces

### Image reference

Same validator as today, `imageReference` in `docker/platform/userd.mjs`:

| Rule | Limit |
|---|---|
| Type | string |
| Length | 1–512 |
| Alphabet | `[a-z0-9][a-z0-9._/@:-]*` (case insensitive) |
| Rejected | empty, whitespace, control characters, leading `-` |

Errors: `image_required`, `bad_image_reference`.

### `userd` (bearer `USERD_TOKEN`; gate only)

| Call | Success | Purpose |
|---|---|---|
| `GET /users/:id/image` | `200 {image, chosen, default, coding}` | Effective image for the next start, saved choice or `null`, and the two platform names |
| `POST /users/:id/image` `{image}` | `200` same shape | Save a choice. Does not start or stop a container |
| `POST /users/:id/image` `{}` | `200` with `chosen: null` | Clear the choice; automatic slim/`dsh-dev` again |

`:id` is the signed-in person's id. The gate takes it from `whois(email)`.
The browser never names another person. Unknown id: `404 not_found`. Missing
bearer: `401`.

`image` in the GET body is the effective name `imageFor(id)` would use now.
`chosen` is the saved reference or `null`.

### Gate `/m/workspaces`

HTML form posts, CSRF as the rest of `/m/`:

| `action` | Fields | Result |
|---|---|---|
| `image` | `image` if non-empty, else `preset` | Save that reference |
| `image-auto` | none | Clear the choice |

JSON `GET /m/workspaces` includes the same `image` object as
`GET /users/:id/image`.

The Image card shows the effective image, whether it is the person's choice,
and that a running Agent Cloud is left alone. The custom field placeholder is
`alice-dsh-coding:1` (a registry-style name). The first remaining slice still
requires the image to already exist on the host.

### Effective image (`imageFor`)

```mermaid
stateDiagram-v2
  [*] --> Automatic: no saved choice
  [*] --> Chosen: saved choice
  Automatic --> Slim: no coding workspace or USERD_IMAGE_DEV empty
  Automatic --> Coding: at least one coding workspace
  Chosen --> Start: inspect ok
  Slim --> Start: inspect ok
  Coding --> Start: inspect ok
  Start --> Running: create and health
  Start --> Failed: missing image, contract, probe, or Docker error
  Chosen --> Automatic: Use automatic image
```

Order:

1. Saved `users[email].image`, if set.
2. Else `USERD_IMAGE_DEV` when the person has a coding workspace and that
   env is non-empty.
3. Else `USERD_IMAGE`.

A saved choice wins over the coding default: the person asked for that
image. Node hosts skip this path entirely (`POST /ensure` returns node
state and never creates `dsh-<id>`).

### Custom-image contract (platform start)

Reuse the BYOC labels already stamped on both platform variants
(`docker/dsh/Dockerfile`):

| Label | Rule |
|---|---|
| `io.agent-os.dsh.contract-version` | Non-negative integer, `>= BYOC_MIN_CONTRACT_VERSION` (default `1`). `0` disables the floor only |
| `io.agent-os.dsh.version` | Present; informational |

Also required, same as BYOC:

- Base entrypoint, health check command `node /usr/local/lib/dsh-healthcheck.mjs`,
  port 3080, `DSH_HOME=/data/dsh-home`, `/workspace`.
- Image already present on the platform Docker engine. `userd` inspects; it
  does not pull.

When the person has a coding workspace, start also requires `git` and `gh`
on `PATH` inside the image (coding spec, decided 2026-12-20). `userd` checks
that with a short-lived probe container from the same image, no network, no
mounts of the person's folders: `git --version` and `gh --version` exit 0.
Platform `dsh-dev` already asserts this at build time; a custom coding image
must too.

Missing labels or a non-integer contract: `image_not_dsh`. Integer below the
floor: `image_needs_upgrade`. Inspect 404: `image_missing`. Probe fail:
`image_missing_tools`.

The same check runs at save (`POST /users/:id/image`, CI1) and at start
(CI1), through one function, `inspectDshImage` in `docker/platform/image-contract.mjs`:

- The contract label `io.agent-os.dsh.contract-version` must be a
  non-negative integer as a whole string (`0`, `1`, `2`; not `01`, `-1`,
  `1.0`, `1 ` or empty). Docker passes inherited labels through to the
  derived image, so an image `FROM` our base carries them unchanged.
- `io.agent-os.dsh.version` must be a non-empty label: its presence shows
  the image was built from a Dockerfile that still sets the contract.
- The image id comes from the inspect (`Id`), not from the requested name.
  The floor is compared with the label value only; the person's choice is
  never rewritten.
- Save and start return the same codes. At save a failed check refuses the
  choice and keeps the previous one. At start it is a failed start, as the
  codes in "Errors" say. Docker unavailable (timeout or error) is
  `docker_unavailable` at save (503) and fails the start like any Docker
  error at start (never a report that the image is invalid).
- A saved choice or the platform coding preset is checked at start; the
  slim default preset (`USERD_IMAGE`) is not (it has no coding tools by
  design and is always the platform's own build).

Platform presets (`USERD_IMAGE`, `USERD_IMAGE_DEV`) still carry the labels
from the shared Dockerfile. A `dsh-dev` built without them is refused at
start with `image_not_dsh`, the same as a custom image: the check is the
same code path for every image except the slim preset, so a platform build
bug is caught instead of running unverified. The image is not started.

### `HostConfig` (unchanged)

Whatever image starts, `userd` still sets: person's home and workspace
binds, optional catalog bind (read-only, for every image), CPU/memory/pids
limits, `CapDrop: ALL`, `no-new-privileges`, the current seccomp exception,
one network per person, health check, restart `on-failure`. The image cannot
add binds, devices, or `Privileged`.

The catalog **token** bind (`DSH_CATALOG_TOKEN_FILE`, the `catalogd` admin
token) is only bound for the platform images `USERD_IMAGE` and
`USERD_IMAGE_DEV`: only our entrypoint (`dsh-catalog.mjs prepare`) reads and
deletes it before DSH starts. A custom image has its own entrypoint and could
keep the token, so it never gets it. Trade-off: catalog plugin calls from a
custom image do not work until a per-person `catalogd` token exists.

## Limits

| Item | Value | Error |
|---|---|---|
| Image reference length | 512 | `bad_image_reference` |
| Contract floor | `BYOC_MIN_CONTRACT_VERSION` (default 1) | `image_needs_upgrade` |
| Probe timeout | 15 s | `image_missing_tools` |
| Inspect timeout | 5 s | `docker_unavailable` (503 at save) |
| Choice applies | next container start | none; running container unchanged |

## Errors

Stable codes. The gate maps them to fixed English. Docker or inspect text
never reaches the browser.

| Code | When | What the person sees |
|---|---|---|
| `image_required` | Save with an empty reference | Enter an image reference. |
| `bad_image_reference` | Fails `imageReference` | That image reference is not valid. |
| `image_missing` | Not present on the host | That image is not on this server. Ask the operator to load it. |
| `image_not_dsh` | Missing or malformed contract labels | That image is not an Agent OS DSH image. |
| `image_needs_upgrade` | Contract below the floor | That image is too old for this platform. Rebuild it from the current DSH base. |
| `image_missing_tools` | Coding workspace and `git` or `gh` missing | That image needs git and gh for a coding workspace. |
| `docker_unavailable` | Docker slow or down at save; the inspect timed out or errored | Couldn't check the image right now. Try again. |
| `not_found` | Unknown user id | 404 |
| `workspace_starting` | Unrelated; listed so image errors stay distinct | existing start page |

Save is refused before the choice is written, so a bad custom name does not
replace a working choice. Start of a previously saved image that later
disappears (operator deleted it) fails `POST /ensure` with the same codes;
the gate shows the matching page and does not fall back to slim or
`dsh-dev`. Falling back would hide the person's choice.

## Boundaries: security, privacy, data

- Only the signed-in person can read or write their choice. The gate uses
  `whois`; `userd` image routes stay bearer-protected.
- `userd` is the only holder of the Docker socket. A custom image never
  receives it.
- No registry pull in CI1: a typed name cannot make the host fetch
  attacker-controlled layers. `inspectImage` only reads the local engine.
- Contract labels are necessary and not sufficient. A hostile image can
  copy labels. Loading the image onto the host is an operator action; the
  remaining risk is accepted until signed images and an allow-list land
  (open question 2). Until then, operators load only images they built or
  reviewed.
- Logs: `userd` may log person id, image name, and error code. No tokens,
  no home paths beyond the existing start line.
- `registry.json` stays mode `0600`. The image field is a name, not a
  secret.
- Node hosts: `/m/workspaces` Image card is hidden or read-only with a
  pointer to `/m/devices`. Saving a platform image for a node host is
  refused (`node_exists` or a dedicated `image_on_node`).

## Failure modes

| Failure | Behaviour |
|---|---|
| Custom image not loaded | Save refused (`image_missing`). Previous choice kept. |
| Docker slow or down at save | Save refused (`docker_unavailable`, 503). Previous choice kept; the name is not called invalid. |
| Image loaded, labels missing | Save refused (`image_not_dsh`). |
| Image present at save, deleted before start | `/ensure` fails with `image_missing`. No silent fallback. |
| Image present at save, replaced by an unlabeled or too-old build before start | `/ensure` fails with `image_not_dsh` / `image_needs_upgrade`. No silent fallback. |
| Docker unavailable at save | Save refused with `docker_unavailable` (503); previous choice kept. |
| Docker unavailable at start | Start fails like any Docker error; next visit tries again. No invalid-image report. |
| Probe fails | `/ensure` fails with `image_missing_tools` (CI2). |
| Docker create fails | Existing `failed` start path; image name in the `userd` log. |
| Person has a running container and saves a new image | Running container unchanged. Next start uses the new image. |
| Several requests at once for a stopped person (custom image or `dsh-dev`) | One start only: the other requests wait for the first one's checks and get `starting` or its result. The section check and the start are shared, so no request removes the container another just created (fix after PR 177; see [Per-person DSH](dsh-per-user.md)). |
| Deploy rebuilds `dsh` or `dsh-dev` | Restart only containers whose image id is the old platform image they were started from. A custom image the deploy did not rebuild stays. `restart-stale-user-dsh.sh` takes the stack's platform images (`<stack>-dsh:local` and `<stack>-dsh-dev:local`) and for each container decides by the image name it was started from. Containers on any other image (custom images, images of another stack) are never removed. (CI3 fixed the old script, whose second call with `dsh-dev` removed every container not on `dsh-dev`, including slim and custom ones.) |
| Person is a node host | Platform image choice unused. |

## Acceptance criteria

- **AC-1** With no saved choice, a person with a coding workspace starts
  from `USERD_IMAGE_DEV`; a person with only general workspaces starts from
  `USERD_IMAGE`.
- **AC-2** The person saves the coding preset or a custom reference that
  exists on the host and meets the contract; the next start uses that
  image; a running container is not replaced.
- **AC-3** **Use automatic image** clears the choice; the next start follows
  AC-1 again.
- **AC-4** A reference that fails `imageReference` is refused; the saved
  choice is unchanged.
- **AC-5** A well-formed name that is not on the host is refused with
  `image_missing`; `userd` does not pull.
- **AC-6** An image on the host without valid contract labels is refused
  with `image_not_dsh`. An image whose contract is below the floor is
  refused with `image_needs_upgrade`.
- **AC-7** With a coding workspace, an otherwise valid image that lacks
  `git` or `gh` is refused with `image_missing_tools`.
- **AC-8** Another signed-in person cannot read or set this person's image.
  Missing bearer on `userd` is `401`.
- **AC-9** The started container has the same binds, limits, `CapDrop`, and
  no Docker socket as a start from the platform image (`docker inspect`).
- **AC-10** A node host never gets a platform `dsh-<id>` from this choice.
- **AC-11** After a deploy that rebuilds `dsh-dev`, a container on a custom
  image whose id did not change is left running; a container on the old
  `dsh-dev` id is removed so the next visit starts the new build.
- **AC-12** `/m/workspaces` shows the effective image, the saved choice,
  and the fixed error text for AC-4 through AC-7. Browser evidence is a
  screenshot of the Image card.

AC-1 through AC-5 and AC-8 are partly covered by PR 164's tests and the
follow-up DR tests. CI1 adds AC-6 at save and at start (labels, floor) and
AC-11 (stale restarts). AC-7 (git/gh probe), AC-9 (docker inspect of a
started custom container) and AC-12 (screenshot of the Image card) are CI2.
The concurrent-`/ensure` fix (after PR 177) is covered by
`coding.test.mjs`: several `/ensure` calls at once for a stopped person on a
custom image and on `dsh-dev` create one container.

## Verification

```bash
make check
node --test docker/platform/coding.test.mjs docker/platform/platform.test.mjs docker/access-gate/gate.test.mjs
python3 -m unittest tests.test_dsh_docker
# Docker host: load a derived image, save it on /m/workspaces, stop the
# person's container, open Agent Cloud, docker inspect dsh-<id> for Image,
# binds, CapDrop, and no docker.sock. Repeat with a missing tag, an
# unlabeled image, and an image without git.
```

## Rollout and rollback

| Slice | What |
|---|---|
| CI0 (done, PR 164) | Image card, `registry.json` choice, `imageReference`, precedence, next-start apply. No inspect, no contract check, no pull ban beyond "whatever Docker does on create". |
| CI1 (this PR) | `image-contract.mjs`: inspect the image on the host, check contract labels and floor; at save and at start (`POST /ensure`). Refuse with the codes above. No pull. Tiny `.dockerignore` for the `node --test` module. |
| CI3 (this PR) | `restart-stale-user-dsh.sh` restarts a container only when its image id is stale for the platform image it was started from; custom images survive a platform rebuild. `deploy.sh` calls it once per stack (both platform images are the script's defaults). |
| CI2 | Coding probe for `git` and `gh`. Gate error pages for start failures. Node-host card hidden. |
| Later | Allow-listed registry pull of signed images; optional Restart now; Dockerfile build service. |

Rollback: revert the slice. `users[email].image` is ignored by code before
PR 164; leftover values can be deleted. Containers keep running until idle.

No database migration.

## Open questions

1. Should CI1 inspect only at save, or also at every start? Proposal: both.
   Save gives a fast error; start catches an image the operator deleted.
2. Until signed registry images exist, is operator-load of a reviewed image
   enough? Proposal: yes for this host's small admitted set; do not add
   public pull in CI1.
3. Should a person without a coding workspace be allowed to pick `dsh-dev`
   or a custom coding image? Proposal: yes. The Image card is per person,
   and extra toolchains do not change authorization.
