# Luma Task System — Security & Reliability

Autonomous execution is secure by default.

## Authorization & scope
- The `luma-tasks` MCP authenticates with a per-run bearer token (24 h max, revoked on run end).
  Project/session/run/task/execution identity is derived from the grant server-side; the model
  may not supply those IDs (rejected 403). A run assigned to a task may read its project but only
  **mutate** its assigned task.
- Plan/ask-mode grants are read-only (only the read tools are registered).
- The AI cannot cancel a task, cannot approve/reject/request-changes a review, and cannot move a
  review-gated task to COMPLETED/DEPLOYING/DEPLOYED until a **human** records APPROVED. It cannot
  widen its own permissions or decide its own approvals (enforced in `TaskStore`/`KnowledgeStore`).

## Execution isolation
- Parallel runs on a repo use isolated git worktrees + branches; no two workers share a working
  directory. A worktree is **not** a security sandbox — sensitive-operation limits come from the
  runner permission + environment, not the directory.
- Autonomous workers run with `autonomousSandbox` / `autonomousApprovalPolicy` from the
  orchestrator config (defaults `workspace-write` / `never`), **independent of** any manual
  unrestricted runner settings. Production/destructive/infra actions should require approval.
- `scopedRunnerEnvironment` strips `PASSWORD`, `JWT_SECRET`, `LUMA_MEMORY_*`, `LUMA_TASKS_*` etc.
  from the runner environment, re-adding only the fresh per-run capability.

## Data protection
- Secret redaction (`redact.ts`) masks API keys, tokens, JWTs and private keys in AI-authored
  technical logs, deployment records, approvals, comments and lifecycle notes before storage.
- Source files, tokens, keys, secrets, machine paths, processes and worktrees are never synced.

## Reliability
- Atomic execution leases prevent duplicate execution; heartbeats + lease expiry + `recover()`
  handle restarts/orphans without reassigning a lease that may still be active.
- Execution timeouts, retry limits (`maxAttempts`), pause and **emergency stop** (halts running
  runs). 15 s scheduling tick; daily DB backup (10 retained) + `POST /api/admin/backup`.
- Immutable audit trails: `task_status_history`, `*_revisions`, `technical_logs`, `deployments`,
  `sync_events` are append-only.

## Residual / follow-up
- Cross-device execution-claim coordination (so Desktop and Cloud never run the same task) rides
  on the sync layer and is the remaining hardening item; stale-lease reassignment is deliberately
  conservative until then.
