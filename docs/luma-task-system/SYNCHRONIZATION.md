# Desktop ⇄ Cloud synchronization (Phase 9)

Two-way, incremental, conflict-preserving sync built on an append-only change log. No external
spreadsheet or task service is involved; both environments keep a full local SQLite copy.

## Model

- **Globally unique IDs** (UUIDs) + **revision numbers** on every record (already true of the
  domain tables).
- **`sync_events`** — append-only log with a monotonic `seq` (AUTOINCREMENT). Each local domain
  change emits a snapshot event (entity type, id, project, op `upsert|delete`, revision,
  content hash, JSON payload, origin device). Emission is best-effort and never blocks the write.
- **`synced_records`** — the materialised per-entity state (revision, content hash, payload,
  deleted flag) used for reconciliation.
- **`sync_cursors`** — per-peer "last applied seq" so pulls are incremental and resumable.
- **`sync_devices`** — device registry (id, name, desktop|cloud, last seen).
- **`sync_conflicts`** — preserved conflicts awaiting resolution.

## Reconciliation (`SyncStore.applyRemote`)

For each incoming event vs the local record:

| Situation | Outcome |
| --- | --- |
| no local record | **applied** (insert/delete) |
| identical content hash | **noop** (idempotent / already have it) |
| remote revision > local | **applied** (local was behind) |
| remote revision < local | **stale_remote** (ours is newer; kept — the peer will pull it) |
| same revision, different content | **conflict** — both versions preserved, nothing overwritten |

Conflicting edits are **never silently merged or overwritten** — least of all specifications and
tasks. Resolution is explicit (`resolveConflict(id, "local"|"remote")`), which writes the chosen
version as a new higher revision so it propagates as the winner.

`SyncEngine.pullFrom(peer)` pulls `eventsSince(cursor)` in batches, applies each, and advances
the cursor. Offline simply means not pulling; on reconnect the persisted cursor resumes where it
left off. Everything is idempotent (content-hash + cursor), so retries with backoff are safe.

## HTTP protocol (`/api/sync/*`)

- `GET /sync/status` — self device id, latest seq, device list, open-conflict count.
- `POST /sync/register` — register/update a device.
- `GET /sync/events?since=&limit=` — serve this instance's events to a peer (pull).
- `POST /sync/apply` — accept a batch of events a peer pushes (push); returns an apply summary.
- `GET /sync/conflicts` and `POST /sync/conflicts/:id/resolve` — review and resolve conflicts.

The authenticated transport between Desktop and Cloud rides on the existing connection; these
endpoints are the sync protocol surface.

## What is NOT synced

Repository source files, authentication tokens, private keys, environment secrets,
machine-specific paths, running processes, git worktrees and device-local settings stay local.
Technical logs and execution history are append-only.

## Sync state labels (for the UI)

`Synced · Syncing · Offline · Pending Changes · Conflict · Sync Failed`.

## Remaining integration

Change emission is wired for projects, repositories, project memory and tasks. Remaining domain
tables (comments, spec revisions, backlog, logs, decisions, deployments, approvals) attach to the
same `emitSync` hook, and a central claim coordinator (so Desktop and Cloud never execute the
same task at once) extends the orchestrator lease across devices — the engine, protocol, cursors
and conflict handling they build on are implemented and tested here.
