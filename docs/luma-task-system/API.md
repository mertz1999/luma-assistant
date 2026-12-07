# Luma Task System — REST API

All routes are under `/api`, return `{ ok: true, data }` or `{ ok: false, error: { message } }`,
and use the same auth as the rest of Luma. Mutations on revisioned records take `expectedRevision`.

## Projects & knowledge folder
- `GET/POST /projects`, `GET/PATCH /projects/:id`
- `GET /projects/:id/export?format=markdown|json|both`
- `GET/POST /projects/:id/repositories`, `GET/PATCH/DELETE /projects/:id/repositories/:repoId`
- Memory (pre-existing): `GET/POST /projects/:id/memory`, …

## Tasks
- `GET /projects/:id/tasks?status=&priority=&repositoryId=&q=&includeArchived=`
- `POST /projects/:id/tasks` · `GET/PATCH /projects/:id/tasks/:taskId`
- `POST …/:taskId/{reorder,duplicate,archive,unarchive,cancel}`
- Lifecycle: `POST …/:taskId/{status,progress,blocker,request-review,review-decision,result,tests,deployment-status}`
- `GET …/:taskId/{history,spec-history,comments}` · `POST …/:taskId/comments`

## Orchestrator
- `GET /orchestrator/config` (config + active executions) · `PUT /orchestrator/config`
- `POST /orchestrator/{enable,disable,pause,resume,emergency-stop,clear-emergency-stop,tick}`
- `GET /orchestrator/executions?taskId=&projectId=&limit=`
- `POST /projects/:id/tasks/:taskId/run-now`

## Knowledge
- Backlog: `GET/POST /projects/:id/backlog`, `PATCH …/:itemId`, `POST …/:itemId/{dismiss,convert}`
- Technical logs: `GET/POST /projects/:id/technical-logs`
- Decisions: `GET/POST /projects/:id/decisions`, `GET/PATCH …/:decisionId`
- Deployments: `GET/POST /projects/:id/deployments`
- Approvals: `GET/POST /projects/:id/approvals`, `POST …/:approvalId/decide` (human)

## Notifications
- `GET /notifications?projectId=&status=` · `POST /notifications/:id/read` · `POST /notifications/read-all`

## Sync
- `GET /sync/status` · `POST /sync/register` · `GET /sync/events?since=&limit=` · `POST /sync/apply`
- `GET /sync/conflicts` · `POST /sync/conflicts/:id/resolve` ({choice: local|remote})

## Admin
- `POST /admin/backup`

## MCP (for runners, not UI)
- `POST /api/mcp/memory` — luma-memory
- `POST /api/mcp/tasks` — luma-tasks (bearer token issued per run; see `MCP.md`)

## SSE
- `GET /api/events` — includes `task.updated`, `knowledge.updated`, `notification.created`,
  `sync.updated`, `repository.updated` alongside the existing run/session events.
