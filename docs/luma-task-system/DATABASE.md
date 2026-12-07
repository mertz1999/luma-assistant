# Luma Task System — Database

Single file `data/projects.sqlite` (better-sqlite3, WAL, foreign keys on). Schema version tracked
by `PRAGMA user_version`; `ProjectStore` runs additive, idempotent migrations on open and refuses
to open a database created by a newer version. Online backups via `ProjectStore.backup()` (keeps
the 10 most recent under `data/backups/`), plus a daily timer and `POST /api/admin/backup`.

## Migration history

| user_version | Added |
| --- | --- |
| 1 | (pre-existing) `assistant_projects`, `project_sessions`, `project_session_aliases`, `project_memory`, `project_memory_revisions`, `project_memory_operations`, `project_run_contexts` |
| 2 | project knowledge columns (description/architecture/infrastructure/default_branch); `project_repositories` |
| 3 | `tasks`, `task_dependencies`, `task_spec_revisions`, `task_spec_snapshots`, `task_comments` |
| 4 | `task_status_history` |
| 5 | `task_executions`, `resource_locks`, `task_system_config` |
| 6 | `backlog_items`, `technical_logs`, `architecture_decisions`, `decision_revisions`, `deployments`, `approvals` |
| 7 | `notifications` |
| 8 | `sync_devices`, `sync_events`, `synced_records`, `sync_cursors`, `sync_conflicts` |

## Conventions

- **Optimistic concurrency** via `revision` on mutable records (projects, repositories, tasks,
  backlog, decisions, approvals); edits pass `expectedRevision` and a 409 is returned on conflict.
- **Soft deletes** (`deleted_at`) for repositories and memory; **append-only** logs for
  `*_revisions`, `task_status_history`, `technical_logs`, `deployments`, `sync_events`.
- **Provenance** (`actor`/`author_kind` + session/run ids) on every AI-authored record.
- **Idempotency**: memory operations via `project_memory_operations`; sync via content hash +
  per-peer cursor; `task_executions` unique index on `run_id`.
- **Transactions**: `db.transaction(fn).immediate()` for every multi-statement mutation.

Table columns are defined in `apps/server/src/project-store.ts` (the single migration site). The
tables map 1:1 to the stores listed in `ARCHITECTURE.md`.
