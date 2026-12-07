# Luma Task System — User Guide

## Opening the Task System

Open Luma and navigate to **`#/tasks`** (e.g. `http://localhost:5175/#/tasks`). The Task System
is a self-contained surface that shares Luma's shell, theme, authentication and live SSE stream.
Use **← Back to Luma** to return to the main workspace.

Pick the project you want to work in from the project selector at the top.

## Sections

- **Dashboard** — live counts (in progress, queued, needs review, blocked, completed, deployed,
  failed), active workers, autonomous-execution status and synchronization status.
- **Tasks** — table or kanban view, search/status filters, and **New task**. Click any task for
  the detail drawer: full specification + acceptance criteria, a status dropdown (transitions are
  validated by the server), **Run now** (manual execution), and the immutable lifecycle history
  with AI/human attribution.
- **Backlog** — capture quick ideas/bugs/tech-debt; **Convert to task** turns one into a full task.
- **Scheduler** — enable/disable autonomous execution, pause/resume, **Emergency stop**, and the
  full configuration: concurrency (global + per-project), Claude/Codex/Cursor worker pools,
  reserved manual slots, retry attempts, and the optional working-hours window + timezone.
- **Active Workers** — currently running executions (runner, model, environment, branch, elapsed)
  and recent execution history.
- **Review Center** — approvals the AI has requested; **Approve / Request changes / Reject**
  (human-only). The nav badge shows the unread count.
- **Technical Logs** — searchable record of significant technical changes with evidence.
- **Deployments** — deployment history (environment, version, commit, status).
- **Sync** — this device, known devices, and any conflicts with side-by-side local/remote
  payloads and **Keep local / Take remote** resolution.

A **notification bell** (top-right) shows task completions, failures, blockers, review requests
and failed deployments, with **Mark all read**.

## How autonomous execution works

1. Create a task (or convert a backlog item) and set its priority, runner and acceptance criteria.
2. Move it to **READY** (or let it sit in the backlog/queue).
3. Enable autonomous execution in **Scheduler** (optionally within a working-hours window).
4. The orchestrator claims eligible tasks (respecting dependencies, priority, concurrency caps and
   the schedule), gives each its own git worktree + branch, and starts a Luma session with the
   `luma-tasks` MCP + `luma-task-management` skill auto-provided.
5. Claude/Codex report status, progress, test evidence, blockers and decisions through the MCP;
   Luma validates every transition and never lets the AI self-approve or self-complete a
   review-gated task. You approve in the **Review Center**.

Everything is also available over REST (`/api/projects/:id/...`, `/api/orchestrator/*`,
`/api/notifications`, `/api/sync/*`) for scripting.
