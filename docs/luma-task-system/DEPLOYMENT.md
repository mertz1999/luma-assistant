# Luma Task System — Deployment & Operations

The task system is part of `@luma/server` and `@luma/web`; there is no extra service to run.

## Build & run
```
npm install
npm run build          # shared + server + web + mcps
npm run migrate        # existing migrate step
npm start              # or: make deploy-start (pm2)
```
On first start the server opens `data/projects.sqlite` and auto-migrates it to the current schema
version (additive; existing data preserved). Dev: `npm run dev`.

## Configuration (env)
- `LUMA_DATA_DIR` — data directory (default `./data`); task DB, backups, worktrees live here.
- `LUMA_DEVICE_ID` — stable sync device id (defaults to hostname).
- `LUMA_DESKTOP=1` — desktop mode (vs cloud).
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` / `TELEGRAM_SESSIONS_THREAD_ID` — optional
  notification push (reused from the existing Telegram integration).
- Runner executables / models as per the existing Luma config (`CLAUDE_CODE_EXECUTABLE`,
  `CODEX_PATH`, `CLAUDE_DEFAULT_MODEL`, …).

## MCP & skill install
The `luma-tasks` MCP is in-process (served at `/api/mcp/tasks`) and injected into every
project-scoped run for Claude (`--mcp-config`), Codex (`-c mcp_servers.luma-tasks.*`) and Cursor
(`~/.cursor/mcp.json`). The `luma-task-management` skill auto-syncs from `skills/` into
`~/.codex/skills`, `~/.claude/skills` and `~/.cursor/skills` at startup. No manual setup needed.

## Autonomous execution
Off by default. Enable + configure in the **Scheduler** UI (`#/tasks`) or `PUT /api/orchestrator/config`.
Set working hours, concurrency, worker pools, retry and autonomous sandbox/approval there.

## Backups & recovery
Daily automatic backup to `data/backups/` (10 retained); trigger manually via `POST /api/admin/backup`.
To recover, stop the server and copy a backup over `data/projects.sqlite`. WAL means the live DB is
crash-safe; interrupted executions are reconciled by `recover()` on startup.

## Desktop ⇄ Cloud sync
Register each instance (`POST /api/sync/register`) and exchange events via `/api/sync/events`
(pull) or `/api/sync/apply` (push) over the authenticated connection. Conflicts surface in the
**Sync** UI for explicit resolution.
