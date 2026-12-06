# luma-tasks MCP

The `luma-tasks` MCP exposes the task system to Claude, Codex and Cursor. It is **in-process**
in `@luma/server` (served at `POST /api/mcp/tasks`), implemented in
`apps/server/src/task-runtime.ts` (`TaskRuntime`), mirroring the `luma-memory` MCP.

## Authentication & scope (run-scoped, server-owned)

- At the start of every project-scoped run, the server issues a random bearer token bound to a
  **grant**: `{ runId, sessionId, projectId, taskId?, executionId?, writable }` (24 h max TTL,
  revoked on run completion/failure/stop).
- The token reaches the runner only as an environment capability (`LUMA_TASKS_TOKEN`) + URL
  (`LUMA_TASKS_URL`); it is stripped from any inherited environment first.
- Every tool call re-authenticates and re-checks that the session still belongs to the project.
- The model may **not** pass `projectId`, `sessionId`, `runId`, `executionId` or `actor` — these
  are server-derived (403 if present). Authorship on every write is a `session` actor carrying
  the run/session IDs, so history is always truthfully attributed.
- A run assigned to a task (`grant.taskId`) may **read** across its project but may only
  **mutate** its assigned task; naming a different task for a write is rejected (403).
- In plan/ask mode the grant is read-only: only the read tools are registered.

## Tools

Project (read): `project_list`, `project_get`, `project_get_context`,
`project_get_instructions`, `project_get_architecture`, `project_get_infrastructure`.

Task (read): `task_list`, `task_get`, `task_get_current`, `task_get_spec`, `task_get_history`.

Task (write — require a writable grant): `task_create`, `task_update_status`,
`task_update_progress`, `task_add_comment`, `task_report_blocker`, `task_request_review`,
`task_submit_result`, `task_report_tests`.

Status transitions and permissions are validated by the server (see Phase 3 /
`taskStatusTransitions`): illegal transitions are rejected, and an AI session cannot cancel,
self-approve, or self-complete a review-gated task.

Knowledge + execution (Phases 10–12): `backlog_list` (read), `backlog_add`, `backlog_update`,
`technical_log_search` (read), `technical_log_add`, `decision_search` (read), `decision_add`,
`deployment_history` (read), `deployment_record`, `request_approval`, `execution_get_current`
(read), `execution_get_history` (read). Writes are attributed to the run's session; technical
logs, deployments and approval requests are auto-scoped to the run's assigned task. Approvals can
only be **decided** by a human (never via the MCP).

## Automatic injection per runner

`apps/server/src/runner-tasks.ts` wires the MCP into each runner for every project run:

| Runner | Mechanism |
| --- | --- |
| Claude | a `<runId>.tasks.json` `--mcp-config` file (`type:http` + `Authorization: Bearer`) |
| Codex  | `-c mcp_servers.luma-tasks.url=… -c …bearer_token_env_var="LUMA_TASKS_TOKEN" …` + env |
| Cursor | a `luma-tasks` entry in `~/.cursor/mcp.json` using `${env:LUMA_TASKS_URL/TOKEN}` |

No manual selection is needed; the tools appear automatically whenever the session is attached
to a project.
