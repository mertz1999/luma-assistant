# Luma Task System — Architecture

Built on the existing Luma monorepo (TypeScript, Express, React/Vite, better-sqlite3, Zod, SSE)
and reusing its project/memory, runner, scheduler and MCP infrastructure.

## Layers

```
apps/web  (React)                      #/tasks surface — Dashboard, Tasks, Scheduler, Review, Sync …
   │ REST (/api/...) + SSE (/api/events)
apps/server (Express)
   ├─ ProjectStore        projects, repositories, memory, sessions, run-contexts  + DB migrations + backup
   ├─ TaskStore           tasks, dependencies, spec revisions/snapshots, comments, status history + lifecycle
   ├─ KnowledgeStore      backlog, technical logs, decisions, deployments, approvals
   ├─ OrchestratorStore   execution config, task_executions (leases), resource locks
   ├─ TaskOrchestrator    eligible-task selection → lease → snapshot → start run → outcome/retry
   ├─ NotificationStore   in-app notifications + dedupe;  Notifier maps events → notifications
   ├─ SyncStore/SyncEngine append-only change log, revisioned reconciliation, conflict preservation
   ├─ MemoryRuntime       luma-memory MCP  (/api/mcp/memory)
   ├─ TaskRuntime         luma-tasks  MCP  (/api/mcp/tasks)  — project/task/knowledge/execution tools
   └─ RunManager          spawns claude/codex/cursor (reused as-is)
packages/shared           Zod schemas + types shared by server and web
```

All task-system data lives in the single `data/projects.sqlite` (decision **D1**) so SQLite can
enforce foreign keys across projects → repositories → tasks → executions/knowledge. The schema is
owned by `ProjectStore` and evolves through additive, idempotent migrations keyed on
`PRAGMA user_version` (1 → 8).

## Key decisions

- **D1** single DB, additive migrations.
- **D2** the `luma-tasks` MCP reuses the memory MCP's run-scoped bearer-token model; identity
  (project/session/run/task/execution) is derived server-side, never from the model.
- **D3** the orchestrator wraps `RunManager.startRun`; it owns leasing/queueing only, so it is
  independent of any individual runner implementation (injected adapter + clock → fully testable).
- **D4** execution, review and deployment statuses are independent axes.
- **D5** sync = append-only change log + revisioned LWW; conflicting spec/task edits are preserved,
  never silently merged.
- **D6** parallel repo work uses git worktrees + branches; a worktree is not a security boundary.

## Control flow (autonomous execution)

1. `TaskOrchestrator.tick()` (15 s timer, or manual) selects eligible tasks (status READY/QUEUED,
   dependencies COMPLETED/DEPLOYED, schedule window, caps) ordered by priority then manual order.
2. Atomically **claims** the task (inserts a `task_executions` lease — the duplicate-execution
   guard), snapshots the spec, sets the task IN_PROGRESS.
3. Starts a real Luma session via the `RunManager` adapter with `taskId`/`executionId` set and an
   isolated git worktree/branch, autonomous sandbox/approval from config.
4. Claude/Codex/Cursor receive the `luma-tasks` MCP + `luma-task-management` skill automatically
   and report status/progress/tests/blockers/decisions; `TaskStore` validates every transition
   and forbids self-approval/self-completion of review-gated tasks.
5. On the run's process outcome the orchestrator records success/failure and retries to
   `maxAttempts`; a successful run does **not** imply a completed task (the AI/human own that).
6. Lifecycle, knowledge and sync changes broadcast over SSE and raise notifications.
