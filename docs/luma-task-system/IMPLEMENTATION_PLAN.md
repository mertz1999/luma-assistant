# Luma Task System — Implementation Plan

Extends the existing Luma Assistant into an autonomous AI development-management platform:
the user defines specifications, projects, priorities and schedules; Claude Code and Codex
execute tasks, manage their own statuses, maintain project knowledge, document technical
changes and report results; Luma owns orchestration, synchronization, security, scheduling,
resource allocation and visibility.

Status legend: `[ ]` not started · `[~]` in progress · `[x]` complete & verified.

---

## Grounding: what already exists (reuse, do not duplicate)

Mapped from the current repository (branch `feature/luma-task-system`, forked off
`codex/cloud-memory-stability-20261205`):

| Concern | Existing implementation | Reuse strategy |
| --- | --- | --- |
| Projects + memory | `apps/server/src/project-store.ts` (`ProjectStore`, raw `better-sqlite3` on `data/projects.sqlite`), schemas in `packages/shared/src/projects.ts`, routes in `apps/server/src/project-api.ts` | Extend `ProjectStore` and co-locate new tables in the same DB for FK integrity. |
| Memory MCP + run-scoped auth | `apps/server/src/memory-runtime.ts` (`MemoryRuntime`: issues per-run bearer token, server-enforced scope, idempotency via `once()`), `runner-memory.ts` | Clone the pattern for a new `TaskRuntime` + `luma-tasks` MCP. |
| Runners | `apps/server/src/index.ts` `RunManager` (claude/codex/cursor spawn, model/effort, `--resume`, MCP config injection) | Orchestrator starts normal runs through `RunManager`; never a parallel runner stack. |
| Scheduler | `index.ts` `AgentScheduleManager` (timer, capacity checks, run-lifecycle linking, `data/agent-schedules.json`) | Generalize into the task orchestrator loop. |
| Realtime | `/api/events` SSE, `broadcastSse()`, `projectStore.onChange` | Emit new `task.*` / `worker.*` / `sync.*` events on the same bus. |
| Cloud / multi-device | `cloud-sessions.ts` (JWT), `remote-relay.ts` (device pairing + WebSocket). No data sync/conflict layer yet. | Build Phase 9 sync on top of the relay + a new append-only change log. |
| Web UI | `apps/web/src/App.tsx` (SPA, Zustand `useUiStore`, TanStack Query, Tailwind tokens in `index.css`), `components/ui/*` | New sidebar sections + pages following the same stack. |
| Notifications | `session-telegram-bridge.*`, `apps/telegram-mcp` | Reuse the send path; add in-app notifications table. |
| MCP registration | `scripts/ensure-*-mcp.cjs` (`claude mcp add --scope user`, `codex mcp add`), managed-skill markers in `index.ts` | New `scripts/ensure-tasks-mcp.cjs` + managed install of the skill. |

### Key technical decisions (ADR-style; see `docs/luma-task-system/DECISIONS` once seeded)

- **D1 — Single database.** All task-system tables live in `data/projects.sqlite`, managed by
  `ProjectStore` (and a cooperating `TaskStore` sharing the same `Database` handle). Rationale:
  SQLite cannot enforce cross-file FKs; tasks/specs/logs all reference `assistant_projects`.
  Schema evolves via additive migrations keyed on `PRAGMA user_version` (1 → 2 → …).
- **D2 — Run-scoped auth reuse.** The `luma-tasks` MCP authenticates with the same per-run
  bearer-token model as memory; identity (project/task/session/run/execution) is derived
  server-side and the model may never supply those IDs. (Mirrors the memory `invoke()` guard.)
- **D3 — Orchestrator over RunManager.** Autonomous execution extends the scheduler loop and
  calls the existing `RunManager.startRun`; the orchestrator owns leasing/queueing only.
- **D4 — Three independent status axes.** `execution_status`, `review_status`,
  `deployment_status` are stored separately so a task can be COMPLETED but not DEPLOYED, etc.
- **D5 — Sync = append-only change log + revisioned LWW, spec edits never silently merged.**
- **D6 — Worktree isolation for parallel repo work; worktrees are not a security boundary.**
  Sensitive operations are gated by backend tools + runner permission, not by the worktree.

---

## Phases & checklist

### Phase 1 — Project knowledge & repositories  `[~]`
- [x] Extend `assistant_projects` with `description`, `architecture`, `infrastructure`, `default_branch` (additive migration, user_version→2).
- [x] `project_repositories` table (multi-repo per project) + CRUD with optimistic revisions, single-primary enforcement, soft delete.
- [x] Extend shared Zod schemas/types (`projectInputSchema`, `Repository`).
- [x] REST routes for repositories + knowledge export.
- [x] Markdown + JSON export of the project knowledge folder.
- [x] Unit tests (new fields, repository CRUD, export) + typecheck/build green.
- [ ] Web UI surfaces (deferred to Phase 13 to avoid duplicate UI work).

### Phase 2 — Task management  `[~]`
- [x] Tables: `tasks`, `task_dependencies`, `task_spec_revisions`, `task_spec_snapshots`, `task_comments` (user_version → 3).
- [x] Full task fields, P0–P4 priority, 16-state `status` + separate review/deployment axes.
- [x] Manual ordering (fractional keys), search/filter, duplicate/archive/cancel.
- [x] Dependency graph with self/cycle rejection; spec revision history; snapshot-on-execution.
- [x] REST router (`task-api.ts`), wired store + SSE `task.updated`; 6 tests pass.
- [ ] Web UI (Phase 13). Validated status-transition machine + history (Phase 3).

### Phase 3 — AI-managed lifecycle  `[~]`
- [x] 16-state machine + validated transitions + immutable `task_status_history` (user_version → 4).
- [x] Lifecycle ops: update status, report progress, report blocker, request review, record
      review decision (human-only), submit result, report tests, set deployment status.
- [x] Separate execution/review/deployment axes; AI cannot cancel, self-approve, or
      self-complete a review-gated task; every event carries actor/session/run provenance.
- [x] 4 lifecycle tests; 24/24 task-system tests pass; typecheck + build green.
- [ ] Exposed to AI via MCP (Phase 6) and surfaced in UI (Phase 13).

### Phase 4 — Scheduler & orchestrator  `[~]`
- [x] `ExecutionConfig` (enable, working hours/days/tz, max concurrent, per-project, worker
      pools, environment limits, retry, timeout, reserved manual slots) — UI-editable via REST.
- [x] `TaskOrchestrator` (DI runner + clock): eligible-task selection (deps, schedule, priority,
      manual order) → atomic lease (`task_executions`) → spec snapshot → status IN_PROGRESS →
      start real Luma session with `taskId`/`executionId` → monitor → outcome/retry → release.
- [x] Leases + expiry, heartbeats on run updates, `recover()` for restart/orphan handling;
      pause/resume/emergency-stop (stops running runs); manual `run-now`; sequential + parallel.
- [x] Real `RunManager` adapter + REST controls + 15s tick timer + run-lifecycle hook.
- [x] 6 deterministic orchestrator tests (simulated runner + injected clock).
- [ ] Cross-device double-claim prevention hardening lands with Phase 9 sync; UI in Phase 13.

### Phase 5 — Claude/Codex integration  `[~]`
- [x] Executions recorded separately per attempt (`task_executions`); every execution creates a
      real Luma session linked by `taskId`/`executionId`; `resource_locks` table + acquire/release.
- [x] Git **worktree isolation + branch-per-task** (`WorktreeManager`): each parallel run on a
      git repo gets its own worktree + `luma/task-<seq>-<exec>` branch; worktree removed on clean
      completion (branch/commits preserved), kept on failure for inspection.
- [ ] Cross-review (Claude↔Codex) + independent-research modes + auto-select refinement.

### Phase 14 — Notifications  `[x]`
- [x] `notifications` table + `NotificationStore` (dedupe via unique key, list, unread count,
      mark read/all). `notification.created` SSE for in-app. `Notifier` maps task lifecycle
      (completed/deployed/failed/blocked/review-requested), approval requests and failed
      deployments to notifications; reuses the existing Telegram config for best-effort push;
      duplicates prevented. REST under `/api/notifications`.

### Phase 5 — Claude/Codex integration  `[ ]`
- [ ] Execution modes (implement/review/cross-review/research/auto-select), per scope config.
- [ ] Every execution ↔ a real Luma session; attempts recorded separately.
- [ ] Git worktree + branch isolation; resource locks for shared infra.

### Phase 6 — `luma-tasks` MCP  `[~]`
- [x] In-process `TaskRuntime` + `/api/mcp/tasks` (chosen over a standalone app to match the
      memory MCP's run-scoped model and direct store access). Run-scoped bearer token; identity
      (project/session/run/task/execution) derived server-side; model-supplied scope rejected.
- [x] Project tools (list/get/context/instructions/architecture/infrastructure) + task tools
      (list/get/get_current/get_spec/create/update_status/update_progress/add_comment/
      report_blocker/request_review/submit_result/report_tests/get_history). Read-only subset
      available in plan/ask mode. Real-transport tests cover scope, cross-task refusal, revocation.
- [x] Knowledge + execution tools now live (backlog_/technical_log_/decision_/deployment_/
      request_approval/execution_get_*) — added with their Phase 10–12 tables.

### Phase 7 — `luma-task-management` skill  `[x]`
- [x] `skills/luma-task-management/SKILL.md` — full lifecycle playbook; evidence-required
      reporting; honesty rules (no fake tests/approvals/completion; no self-permission).

### Phase 8 — Auto MCP & skill install  `[~]`
- [x] luma-tasks MCP auto-injected **per run for Claude, Codex and Cursor** alongside luma-memory
      (Claude `--mcp-config`, Codex `-c mcp_servers.luma-tasks.*` + env token, Cursor
      `~/.cursor/mcp.json` with env interpolation); token scoped per run and revoked on completion.
- [x] Skill auto-synced from `skills/` into `~/.codex/skills`, `~/.claude/skills` and (new)
      `~/.cursor/skills` at startup and on refresh (managed-skill markers; no overwrite of
      user-owned skills).
- [ ] Settings page + health checks + explicit version management + manual repair (Phase 13 UI).
- [ ] Desktop-mode skill sync (currently skipped in desktop mode by existing design) revisited
      with the Phase 8 settings surface.

### Phase 9 — Desktop⇄Cloud sync  `[~]`
- [x] Global IDs + revisions; `sync_events` append-only log (monotonic seq); `synced_records`;
      `sync_cursors`; `sync_devices`; `sync_conflicts`. `SyncStore` + `SyncEngine`.
- [x] Incremental (per-peer cursor), idempotent (content-hash), offline/reconnect-safe, deletion
      sync; revisioned LWW with **conflict detection + preservation** (never silently overwrites
      spec/task), explicit resolution. HTTP protocol `/api/sync/*`. 4 two-device tests.
- [x] Emission wired for projects, repositories, memory, tasks; `sync.updated` SSE.
- [ ] Emission for remaining tables + central cross-device execution claim coordinator; sync UI.

### Phase 15 — Database & backend  `[~]`
- [x] All task-system tables, indexes, transactional updates, additive migrations (user_version
      1→8), revision validation, soft-deletes/append-only logs across the stores built in
      Phases 1–14. Orchestration kept independent of runner implementations (DI).
- [ ] Automated DB backup/restore helper + restore-recovery drill (Phase 16/17).

### Phase 10 — Technical logs & decisions  `[~]`
- [x] `technical_logs` (append-only; resource/category/prev→new state/reason/result/evidence/
      rollback, with actor+session+run) + `architecture_decisions` (numbered, revisioned with
      `decision_revisions`). Full-text search; MCP + REST; provenance on every entry.
- [ ] Auto-captured command events (beyond AI summaries) — richer evidence capture in Phase 16.

### Phase 11 — Backlog  `[x]`
- [x] `backlog_items`; user + AI add (via MCP `backlog_add`); update; convert to a task;
      dismiss. Priority + optional note + repository; status open/converted/dismissed.

### Phase 12 — Review & deployment  `[~]`
- [x] `approvals` (AI requests via `request_approval`; **human-only** decision; bound to task +
      revision + proposed action) + `deployments` (append-only, environment/commit/version/
      status/health/rollback). MCP + REST.
- [ ] Review Center UI + project deployment config + CI/CD integration (Phase 13 + follow-up).

### Phase 13 — UI  `[~]`
- [x] Self-contained Task System surface at `#/tasks` (`apps/web/src/tasks/`), reusing the Luma
      design tokens + Button/Card/Badge + `request` client + SSE. Sections: Dashboard, Tasks
      (table + kanban + detail drawer + create + status/run-now), Backlog (add/convert),
      Scheduler (full orchestrator config + enable/pause/emergency-stop), Active Workers,
      Review Center (approve/reject/request-changes), Technical Logs (search), Deployments,
      Sync (devices + conflict resolve), plus a live notification bell. Web typecheck + build green.
- [ ] Calendar view, in-UI spec editing, and a launcher entry in the main workspace nav
      (currently reached via `#/tasks`) are follow-ups.

### Phase 14 — Notifications  `[ ]`
- [ ] `notifications` table; Telegram + in-app; dedupe; daily summaries.

### Phase 15 — DB & backend  `[ ]`
- [ ] Finalize all tables, indexes, transactional updates, migrations, backups, recovery.

### Phase 16 — Security & reliability  `[~]`
- [x] Run-scoped MCP permissions, task-scoped worker authorization, server-derived identity,
      worktree isolation, resource locks, secret redaction, approval enforcement, no
      self-approval/self-escalation, execution timeouts, retry limits, emergency stop, restart
      recovery, configurable autonomous sandbox/approval (independent of manual), DB backup.
- [ ] Central cross-device execution-claim coordinator (rides on Phase 9 sync).

### Phase 17 — Testing  `[~]`
- [x] Unit tests across every store/runtime (81 passing); simulated-runner **end-to-end** test
      (define → orchestrate → AI-reports-via-MCP → human review → complete → notify); security
      tests (redaction, backup). Full `npm run typecheck` + `npm run build` green.
- [ ] Controlled real-runner smoke test (needs an installed Claude/Codex CLI + credentials).

### Phase 18 — Docs & delivery  `[x]`
- [x] `docs/luma-task-system/`: IMPLEMENTATION_PLAN, ARCHITECTURE, DATABASE, API, MCP, SKILLS,
      SYNCHRONIZATION, SECURITY, DEPLOYMENT, USER_GUIDE, CHANGELOG. README section added.
      Per-phase records kept in CHANGELOG; final report in the delivery summary.

---

## Per-phase completion record
Each completed phase appends to `CHANGELOG.md`: completed functionality, files changed,
decisions, test results, known issues, remaining work.
