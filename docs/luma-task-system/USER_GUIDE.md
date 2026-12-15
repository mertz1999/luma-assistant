# Luma Task System — User Guide

## Opening the Task System

Open Luma and navigate to **`#/tasks`** (e.g. `http://localhost:5175/#/tasks`). The Task System
is a self-contained surface that shares Luma's shell, theme, authentication and live SSE stream.
Use **← Back to Luma** to return to the main workspace.

The board opens in Kanban with **All projects** selected. Pick a project when you want to focus.

## Four stages

- **To do** — not started, paused, or approved and ready to continue.
- **Working** — waiting to start, implementing, testing, checking results or deploying.
- **Needs you** — review, requested changes, missing information, a failed run or an unfinished required deployment.
- **Done** — requested work and required review/deployment are complete.

Use **Start**, **Open session**, **Review result**, **Retry**, **Continue** or **Run again** as offered.
Review a saved result before approving it. **Request changes** saves your feedback and starts a
continuation when the prior run has finished. Required deployment still needs release verification
after approval. Extra instructions and execution options live under **Advanced options** or
**Execution settings**. The first message sends extra instructions, the frozen task specification
and acceptance criteria, then clear instructions for reporting progress, Needs you and Done.

**More actions → Queue next run** keeps an active chat running; the next attempt waits for it.
Detailed engine statuses and history are preserved. Archived/cancelled tasks have a separate filter.

## Sections

- **Dashboard** — four-stage counts, autonomous-execution status and synchronization status.
- **Tasks** — responsive Kanban or table view, search/stage filters, and **New task**. Click any task
  for its result, next action, instructions, session popup and immutable lifecycle history.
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
