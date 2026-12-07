# Luma Task System — Changelog

## Phases 16–18 — Security hardening, end-to-end tests, documentation ✅

**Completed functionality**
- **Security (16):** secret redaction (`redact.ts`) applied to AI-authored technical logs,
  deployment records, approvals, comments and lifecycle notes; configurable autonomous-worker
  permissions (`autonomousSandbox`/`autonomousApprovalPolicy`, independent of manual settings);
  online DB backup (`ProjectStore.backup`, 10 retained) + `POST /api/admin/backup` + daily timer.
  (Run-scoped MCP auth, worktree isolation, no self-approval/escalation, leases/timeouts/retry/
  emergency-stop/recovery were delivered in earlier phases.)
- **Testing (17):** a simulated-runner **end-to-end** test exercises the full production path —
  define a task → orchestrator claims + starts → the AI reports progress, records a technical log
  and requests review over the **real luma-tasks MCP** → the AI is blocked from self-completing a
  review-gated task → a human approves → the AI completes → the orchestrator records the outcome →
  a completion notification is raised → the AI reads its execution history. Plus security tests
  (redaction + backup).
- **Docs (18):** ARCHITECTURE, DATABASE, API, SECURITY, DEPLOYMENT, USER_GUIDE added (joining
  IMPLEMENTATION_PLAN, MCP, SKILLS, SYNCHRONIZATION, CHANGELOG); README section added.

**Files** — `apps/server/src/redact.ts` (new); `knowledge-store.ts`, `task-store.ts` (redaction);
`packages/shared/src/tasks.ts` (autonomous permission config); `apps/server/src/project-store.ts`
(`backup`); `apps/server/src/index.ts` (backup endpoint + timer, autonomous perms from config);
`apps/server/tests/{security,e2e}.test.ts` (new); `docs/luma-task-system/*`, `README.md`.

**Test results** — full server suite **81/81** (adds e2e + 3 security); `npm run typecheck` +
`npm run build` green.

**Known issues / remaining** — Controlled real-runner smoke test needs an installed CLI +
credentials; central cross-device execution-claim coordinator rides on the sync layer; Phase 5
cross-review/research modes and the Phase 13 calendar view + main-nav launcher remain as polish.

## Phase 13 — User interface ✅ (first full surface)

**Completed functionality**
- A self-contained Task System UI under `apps/web/src/tasks/`, mounted at `#/tasks` via a hash
  route in `main.tsx` (same app shell, design tokens, `request` client and `/api/events` SSE), so
  it ships without destabilising the 308 KB `App.tsx`.
- Sections, all wired to the real REST API (no mock data): **Dashboard** (live status counts +
  orchestrator + sync), **Tasks** (table + kanban + detail drawer with spec/acceptance/history,
  status transitions, run-now, create), **Backlog** (add + convert-to-task), **Scheduler** (full
  `ExecutionConfig` editor + enable/disable/pause/resume/emergency-stop), **Active Workers**
  (running + recent executions), **Review Center** (approve/request-changes/reject — human
  actions), **Technical Logs** (search), **Deployments**, **Sync** (devices + conflict resolve),
  plus a **notification bell** with unread badge and mark-all-read.
- Live updates: a single `EventSource` invalidates task-system queries on
  task/knowledge/notification/sync/run events.

**Files** — `apps/web/src/tasks/{api.ts,shared.tsx,TasksView.tsx,TaskSystemApp.tsx}` (new);
`apps/web/src/main.tsx` (hash-routed mount); `docs/luma-task-system/USER_GUIDE.md` (new).

**Test results** — web `tsc --noEmit` clean; `vite build` succeeds; full workspace typecheck +
build green; server suite still **77/77**.

**Known issues / remaining** — Calendar view, in-UI spec editing, and a launcher button in the
main workspace nav (currently reached via `#/tasks`) are follow-ups. Component-level tests are not
added (the app has no component test harness); verification is typecheck + production build.

## Phase 9 — Desktop ⇄ Cloud synchronization ✅ (engine + protocol)

**Completed functionality** (schema v8)
- Append-only `sync_events` (monotonic seq), `synced_records` (materialised state),
  `sync_cursors` (per-peer incremental position), `sync_devices` (registry), `sync_conflicts`.
- `SyncStore.recordChange()` snapshots a local change + appends an event (content-hashed).
  `applyRemote()` reconciles: apply-when-behind, noop-when-identical, keep-when-newer, and
  **conflict + preserve both when the same revision diverges** — never silently overwriting
  specs/tasks. `SyncEngine.pullFrom(peer)` pulls incrementally, idempotently, resumable after
  offline, advancing the per-peer cursor. Conflicts resolved explicitly (local/remote → new rev).
- HTTP protocol `/api/sync/{status,register,events,apply,conflicts,conflicts/:id/resolve}`;
  change emission wired for projects, repositories, memory and tasks; `sync.updated` SSE.
- Excluded from sync by design: source files, tokens, keys, secrets, machine paths, processes,
  worktrees, device settings.

**Files** — `packages/shared/src/sync.ts` (new) + export + SSE kind; `apps/server/src/project-store.ts`
(schema v8); `apps/server/src/sync-store.ts`, `sync-api.ts` (new); `apps/server/src/index.ts`
(construct, register device, emitSync in project/task onChange, SSE, mount router);
`apps/server/tests/sync.test.ts` (new); `docs/luma-task-system/SYNCHRONIZATION.md` (new).

**Test results** — `sync.test.ts` 4/4 two-device tests (incremental+idempotent propagation,
deletion + stale-remote, concurrent-edit conflict preserved + resolved without data loss,
offline-then-reconnect bulk sync + device registry). Full server suite **77/77**; typecheck +
build clean.

**Known issues / remaining** — Emission for the remaining tables attaches to the same hook; a
central cross-device execution-claim coordinator and the sync-state UI are follow-ups.

## Phase 5 (worktree isolation) + Phase 14 (notifications) ✅

**Completed functionality**
- **Git worktree + branch isolation** (`apps/server/src/worktree.ts`, `WorktreeManager`): each
  parallel autonomous run on a git repository gets its own worktree under `data/worktrees/<exec>`
  on a fresh `luma/task-<seq>-<exec8>` branch off HEAD, so no two workers share a working
  directory. The orchestrator adapter creates it at start and records branch + worktree path on
  the execution; the worktree is removed on clean completion (branch + commits preserved) and
  kept on failure/stop for inspection. Non-git workspaces fall back to the raw path.
- **Notifications** (schema v7 `notifications`, `NotificationStore` + `Notifier`): in-app feed
  with dedupe (unique dedupe key), list, unread count, mark read / read-all, `notification.created`
  SSE. The notifier maps task lifecycle (COMPLETED/DEPLOYED/FAILED/BLOCKED/NEEDS_HUMAN_REVIEW —
  only on a real status change), approval requests and failed deployments to notifications, and
  reuses the existing Telegram config (`TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`) for best-effort
  push. Duplicate notifications are prevented. REST under `/api/notifications`.

**Files** — `apps/server/src/worktree.ts`, `notification-store.ts` (new); `packages/shared/src/knowledge.ts`
(notification types), `src/index.ts` (`notification.created` SSE); `apps/server/src/project-store.ts`
(schema v7); `apps/server/src/task-store.ts` (`onLifecycle(task, kind, fromStatus)` hook);
`apps/server/src/index.ts` (construct worktree manager + notification store + notifier, SSE,
Telegram delivery, worktree create/cleanup in the orchestrator adapter, notification REST);
`apps/server/tests/worktree.test.ts`, `notifications.test.ts` (new).

**Test results** — `worktree.test.ts` 1/1 (real git: isolate, branch, cleanup-preserves-branch),
`notifications.test.ts` 3/3 (dedupe/list/read; lifecycle mapping; approval + failed-deploy).
Full server suite **73/73**; typecheck + build clean.

**Known issues / remaining** — Cross-review (Claude↔Codex) + research modes + auto-select
refinement are the rest of Phase 5. Notification *preferences* + daily summaries, and the
in-app notification UI, come with Phase 13.

## Phases 10–12 — Technical logs, decisions, backlog, deployments & approvals ✅

**Completed functionality** (schema v6; `KnowledgeStore` sharing projects.sqlite)
- **Backlog** (`backlog_items`): user + AI add, update (optimistic revision), convert to a real
  task (marks the item converted + links the task), dismiss; priority + note + repository.
- **Technical logs** (`technical_logs`, append-only): resource, category (code/server/pods/k8s/
  docker/db/api/networking/dns/cicd/deps/infra/security/deployment/other), previous→new state,
  reason, result, verification evidence, rollback — with actor + session + run. Text/category search.
- **Architecture decisions** (`architecture_decisions`, numbered, revisioned via
  `decision_revisions`): context/decision/reason/alternatives/consequences/related tasks/status;
  update bumps revision and snapshots; full-text search.
- **Deployments** (`deployments`, append-only): environment, commit, version, status, result,
  health checks, rollback info, url, with provenance.
- **Approvals** (`approvals`): AI requests (`request_approval`) bound to task + revision +
  proposed action; **only a human may decide** (approve/reject/request-changes); double-decision
  rejected. This is the Review Center's data spine.
- **MCP:** the tools deferred in Phase 6 are now live in `luma-tasks` — `backlog_list/add/update`,
  `technical_log_add/search`, `decision_add/search`, `deployment_record/history`,
  `request_approval`, `execution_get_current/history`. Reads in the read-only subset; writes
  attributed to the session; logs/deployments/approvals auto-scoped to the run's assigned task.
- **REST:** `/api/projects/:id/{backlog,technical-logs,decisions,deployments,approvals}` incl.
  backlog convert and human approval decide; `knowledge.updated` SSE.

**Files** — `packages/shared/src/knowledge.ts` (new), `src/index.ts` export + SSE kind;
`apps/server/src/project-store.ts` (schema v6); `apps/server/src/knowledge-store.ts`,
`knowledge-api.ts` (new); `apps/server/src/task-runtime.ts` (merged knowledge/execution tools);
`apps/server/src/index.ts` (construct, SSE, router, `taskRuntime.executions`);
`apps/server/tests/knowledge.test.ts` (new); `task-mcp.test.ts` (MCP knowledge coverage).

**Test results** — `knowledge.test.ts` 5/5, `task-mcp.test.ts` 4/4 (now incl. knowledge-over-MCP),
full server suite **69/69**; typecheck + build clean.

**Known issues / remaining** — Auto-captured command evidence (beyond AI summaries), Review
Center UI, project deployment config + CI/CD integration are Phase 13/16 follow-ups.

## Phase 4 — Autonomous task orchestrator ✅ (+ Phase 5 execution/lock primitives)

**Completed functionality**
- Schema v5: `task_executions` (one row per attempt, with lease owner/expiry, heartbeat, run &
  session ids, snapshot, branch, worktree path, outcome), `resource_locks`, `task_system_config`.
- `ExecutionConfig` (`@luma/shared`): enable/pause/emergency-stop, working hours/days/timezone,
  max concurrent (global + per-project), Claude/Codex/Cursor worker pools, desktop/cloud limits,
  retry max-attempts, execution timeout, reserved manual slots, default runner. Stored in
  `task_system_config`, edited over REST.
- `TaskOrchestrator` (`orchestrator.ts`) — dependency-injected runner + clock for deterministic
  tests. Scheduling pass: pick eligible tasks (status READY/QUEUED, dependencies COMPLETED/
  DEPLOYED, `scheduledStartAt` due, no active execution), sorted by priority then manual order;
  enforce global/per-project/per-runner/per-environment caps and the schedule window; **atomically
  claim** a task (the lease prevents duplicate execution); snapshot the spec; move it to
  IN_PROGRESS; start a real Luma session via the `RunManager` adapter with `taskId`/`executionId`
  set (so the MCP grant is scoped to the assignment); on process outcome, record success/failure
  and retry up to `maxAttempts`. A completed run never auto-completes the task (the AI owns that).
- Lease expiry + heartbeats (bumped on run updates) + `recover()` to orphan-and-requeue
  interrupted executions on restart (without reassigning a lease that has not actually expired).
- Controls: enable/disable/pause/resume, **emergency stop** (stops running runs + fails their
  tasks), manual **run-now**, manual **tick**. REST under `/api/orchestrator/*` and
  `/api/projects/:p/tasks/:t/run-now`; a 15s background tick; wired to `run.lifecycle`.

**Files** — `packages/shared/src/tasks.ts` (`executionConfigSchema`, `TaskExecution`,
`ResourceLock`); `apps/server/src/project-store.ts` (schema v5); `apps/server/src/orchestrator-store.ts`,
`orchestrator.ts` (new); `apps/server/src/index.ts` (construct, adapter, REST, timer, lifecycle
hook, `.tasks.json` cleanup); `apps/server/src/task-store.ts` (status-history ordering fix);
`apps/server/tests/orchestrator.test.ts` (new).

**Decisions** — Orchestrator is a DI core wrapping `RunManager.startRun`, not a parallel runner
stack (D3). Autonomous workers run with `sandbox: workspace-write`, `approvalPolicy: never` (they
cannot prompt) rather than inheriting manual unrestricted settings — Phase 16 tightens this.
Cross-device double-claim prevention is the single-DB lease today; Phase 9 extends it to a
central coordinator. Fixed a real ordering bug: `task_status_history` now tie-breaks by `rowid`
(insertion order), not a random UUID, so same-millisecond events read back deterministically.

**Test results** — `orchestrator.test.ts` 6/6 (eligibility/deps/priority, concurrency caps,
atomic lease / no double execution, completion-isn't-completion + retry-to-maxAttempts, pause/
emergency-stop/run-now, schedule window + orphan recovery). Full server suite **63/63**, stable
across repeated runs; `npm run typecheck` + `npm run build` clean.

**Known issues / remaining** — Git worktree isolation + branch-per-task + cross-review/research
modes are the rest of Phase 5. Orchestrator UI (Active Workers, Scheduler) is Phase 13.

## Phases 6–8 — luma-tasks MCP, skill, and automatic install for all runners ✅

**Completed functionality**
- **`luma-tasks` MCP** (`apps/server/src/task-runtime.ts`): in-process, served at
  `/api/mcp/tasks`, mirroring `MemoryRuntime`'s security model — a per-run bearer token whose
  grant carries project/session/run and (for autonomous runs) task/execution identity. The
  model can never supply those IDs; `task_create` etc. are rejected if they do. A session
  assigned to a task may read across its project but may only *mutate* its assigned task.
  Tools: `project_list/get/get_context/get_instructions/get_architecture/get_infrastructure`,
  `task_list/get/get_current/get_spec/get_history/create/update_status/update_progress/
  add_comment/report_blocker/request_review/submit_result/report_tests`. Read-only subset only
  in plan/ask mode.
- **Auto-injection for Claude, Codex and Cursor on every project run** (`runner-tasks.ts` +
  `index.ts`): Claude gets a second `--mcp-config` file; Codex gets `-c mcp_servers.luma-tasks.*`
  args + `LUMA_TASKS_TOKEN` env; Cursor gets a `~/.cursor/mcp.json` entry with env interpolation.
  Tokens are issued at run start next to memory and revoked on completion; secrets are stripped
  from the runner environment (`scopedRunnerEnvironment` now also strips `LUMA_TASKS_*`).
- **Skill** `skills/luma-task-management/SKILL.md` (Phase 7): the lifecycle playbook + honesty
  rules. Auto-synced from `skills/` into `~/.codex/skills`, `~/.claude/skills` and now
  `~/.cursor/skills` at startup/refresh via the existing managed-skill mechanism.

**Files** — `packages/shared/src/tasks.ts` (`taskToolSchemas`, `taskReadOnlyTools`),
`packages/shared/src/index.ts` (RunConfig `taskId`/`executionId`); `apps/server/src/task-runtime.ts`,
`runner-tasks.ts` (new); `apps/server/src/runner-memory.ts` (strip list); `apps/server/src/index.ts`
(construct runtime, issue/revoke grant, inject per runner, `/api/mcp/tasks` route, URL, Cursor
skill target, plan-mode read tools); `skills/luma-task-management/SKILL.md`,
`docs/luma-task-system/MCP.md`, `SKILLS.md` (new); `apps/server/tests/task-mcp.test.ts` (new).

**Decisions** — In-process MCP (not a standalone app) because it needs the run-scoped grant and
direct `TaskStore`/`ProjectStore` access, exactly like memory. Knowledge/execution tools
(spec/backlog/log/decision/deployment/execution_*) are intentionally **not stubbed**; they ship
with their tables in Phases 10–12 so no tool is non-functional.

**Test results** — `task-mcp.test.ts` 3/3 (real StreamableHTTP transport: tool discovery,
server-owned scope, cross-task refusal, read-only mode, revocation). Full server suite **57/57**;
`npm run typecheck` + `npm run build` clean.

**Known issues / remaining** — Settings page with per-runner install health/version/repair is
Phase 13 UI. Desktop-mode skill sync is skipped by the existing design and will be revisited with
that settings surface (the MCP auto-injection works in both desktop and cloud regardless).

## Phase 3 — AI-managed task lifecycle ✅

**Completed functionality**
- `task_status_history` table (`user_version` 3 → 4), append-only. Every lifecycle event
  records kind, from/to status, review+deployment status, progress, note, actor
  (user|session + session/run IDs) and timestamp.
- Server-validated 16-state transition machine (`taskStatusTransitions` in `@luma/shared`);
  illegal transitions are rejected (409).
- Lifecycle operations on `TaskStore`: `updateStatus`, `reportProgress`, `reportBlocker`
  (→ BLOCKED + blocker text, auto-cleared on resume), `requestReview` (→ NEEDS_HUMAN_REVIEW,
  review REQUESTED), `recordReviewDecision` (**human-only**), `submitResult`, `reportTests`
  (records PASS/FAIL + evidence, never auto-completes), `setDeploymentStatus`, `statusHistory`.
- Permission rules (decision D4 + security): an AI *session* actor may not cancel a task, may
  not approve/reject/request-changes on a review, and may not move a review-gated task to
  COMPLETED/DEPLOYING/DEPLOYED until a human has recorded APPROVED. Execution, review and
  deployment statuses remain independent (a task can be COMPLETED but not DEPLOYED).

**Files** — `packages/shared/src/tasks.ts` (transition map, lifecycle schemas, `TaskStatusEvent`);
`apps/server/src/project-store.ts` (schema v4 + `task_status_history`); `apps/server/src/task-store.ts`
(lifecycle methods, provenance, permission guards); `apps/server/src/task-api.ts` (status/progress/
blocker/review/result/tests/deployment/history routes); `apps/server/tests/task-lifecycle.test.ts` (new).

**Test results** — `task-lifecycle.test.ts` 4/4; full task-system suite 24/24; typecheck + build green.

**Known issues / remaining** — Review decisions over REST currently assume a human caller
(`{kind:"user"}`); authenticated human identity + the Review Center UI arrive with Phase 12/13.
AI access to these operations is wired in Phase 6 (luma-tasks MCP), which passes a session actor
derived from the run grant.

## Phase 2 — Task management ✅ (lifecycle validation follows in Phase 3)

**Completed functionality**
- New tables (`user_version` 2 → 3): `tasks`, `task_dependencies`, `task_spec_revisions`,
  `task_spec_snapshots`, `task_comments`. Owned/migrated by `ProjectStore`, queried by `TaskStore`.
- Full task record: project+repository, title/description/Markdown spec/acceptance criteria,
  P0–P4 priority, 16-state `status` plus independent `review_status` / `deployment_status`
  (decision D4), assigned runner/model/effort, environment (desktop/cloud/auto), scheduled
  start, deadline, max execution time, max attempts, review/deployment requirements, progress,
  blocker, git branch/PR, timestamps and optimistic `revision`.
- Create/get/list/update, manual reorder (fractional order keys), duplicate, archive/unarchive,
  cancel. Search + filter (status/priority/repo/runner/text). Dependency graph with self- and
  cycle-rejection. Spec revision history (append-only) and an immutable spec snapshot captured
  when execution begins so edits never mutate an active assignment.
- Comments/feedback with user or session authorship.

**Files** — `packages/shared/src/tasks.ts` (schemas/types), `src/index.ts` export +
`task.updated` SSE kind; `apps/server/src/project-store.ts` (schema v3 + task DDL);
`apps/server/src/task-store.ts`, `task-api.ts` (new); `apps/server/src/index.ts` (wire store,
onChange→SSE, mount router); `apps/server/tests/tasks.test.ts` (new).

**Decisions** — Status kept as the canonical 16-state lifecycle with review/deployment on their
own axes, so a task may be COMPLETED but not DEPLOYED. Schema stays in `projects.sqlite` (D1).
Lifecycle *transition validation* + immutable `task_status_history` deferred to Phase 3 so the
state machine and MCP permissions land together.

**Test results** — `tasks.test.ts` 6/6, `projects.test.ts` 14/14 (no regression), full
`npm run typecheck` clean, `npm run build` exit 0.

**Known issues / remaining** — No web UI yet (Phase 13). `status` is currently only set by
create/cancel; validated transitions arrive in Phase 3.

## Phase 1 — Project knowledge & repositories ✅

**Completed functionality**
- Extended `assistant_projects` with `description`, `architecture`, `infrastructure`,
  `default_branch` via an additive `user_version` 1 → 2 migration (existing rows preserved,
  new columns defaulted). Opening a v1 DB auto-migrates; a newer DB is still rejected.
- New `project_repositories` table — multiple repositories per project, each with git URL,
  Desktop path, Cloud path and default branch. CRUD with optimistic `revision` locking,
  single-primary enforcement (promoting one demotes the rest), and soft delete.
- Knowledge export: `exportProject(projectId, "markdown" | "json" | "both")` renders the
  Overview / Instructions / Architecture / Infrastructure / Repositories / Memory folder.
- REST surface added under the existing project router, plus a new `repository.updated` SSE
  event kind so clients refresh live.

**Files created / modified**
- `packages/shared/src/projects.ts` — project schema fields; `repositoryInput/Update/Remove`
  schemas; `Repository` type; `projectExportFormatSchema`; `repositoryCount` on `Project`.
- `packages/shared/src/index.ts` — `repository.updated` added to `sseEventKinds`.
- `apps/server/src/project-store.ts` — `PROJECT_DB_VERSION`, `addColumn()` migration helper,
  repositories table, extended `projectRow/createProject/updateProject`, repository CRUD,
  `exportProject()`.
- `apps/server/src/project-api.ts` — repository routes + `GET /projects/:id/export`.
- `apps/server/tests/projects.test.ts` — 3 new tests (knowledge fields, repository CRUD,
  export).
- `docs/luma-task-system/IMPLEMENTATION_PLAN.md`, `CHANGELOG.md` — new.

**Technical decisions** — D1 (single DB, additive migrations) applied; repositories live in
`projects.sqlite` for FK integrity to `assistant_projects`. Project UI surfaces deferred to
Phase 13 to avoid building task UI twice.

**Test results** — `apps/server/tests/projects.test.ts`: 14/14 pass (11 pre-existing + 3 new).
Full `npm run typecheck`: all 5 packages clean. `npm run build`: exit 0. Manual migration check:
a synthesized v1 DB with an existing project migrated to v2 with the row and its revision
preserved and new fields defaulted.

**Known issues / remaining work** — No web UI yet for the new fields/repositories (Phase 13).
Export currently covers knowledge that exists today; it will grow to include specs, tasks,
backlog, logs, decisions and deployments as those tables land in Phases 2, 10, 11, 12.
