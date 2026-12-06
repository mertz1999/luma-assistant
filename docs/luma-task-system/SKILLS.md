# luma-task-management skill

`skills/luma-task-management/SKILL.md` teaches Claude and Codex (and Cursor) how to work a Luma
task end-to-end using the `luma-tasks` and `luma-memory` MCP tools: identify the assignment,
read the full spec + acceptance criteria + frozen execution snapshot, load project context and
prior decisions, drive the lifecycle status honestly, document changes/decisions in memory,
report tests with real evidence, report blockers with the exact unblock requirement, request
human review when required, submit a final result, and capture follow-ups — **without ever
faking tests, approvals, deployment, or completion, and without widening its own permissions.**

## Automatic installation

The skill is a repo-owned managed skill under `skills/`. At server startup and on refresh,
`syncRepoSkills()` (in `apps/server/src/index.ts`) copies every `skills/<name>/` directory into:

- `~/.codex/skills/<name>` (Codex)
- `~/.claude/skills/<name>` (Claude)
- `~/.cursor/skills/<name>` (Cursor — added for the task system)

Each copy carries a `.luma-managed-skill.json` marker so Luma can update it in place without
ever overwriting a user-authored skill of the same name (such a conflict is reported, not
clobbered). No manual selection is required for the skill to be available to the runners.

### Note on desktop mode

`syncRepoSkills()` currently returns early in desktop mode (existing product behavior, since
desktop manages per-machine skills differently). The `luma-tasks` **MCP** is still injected on
every project run in both desktop and cloud. Surfacing desktop skill install (and per-runner
install health/version/repair) is tracked with the Phase 8 settings page in Phase 13.
