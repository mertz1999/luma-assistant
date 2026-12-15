---
name: luma-task-management
description: Use whenever you are working on a Luma project task, or when the luma-tasks MCP tools are available. Teaches how to read a task specification, manage its lifecycle status honestly, document changes and decisions, report tests and blockers with evidence, and request human review — without ever faking completion, approvals, or results.
---

# Luma Task Management

You are executing work inside a Luma project. The **`luma-tasks`** MCP tools let you read your
assignment and report your progress; the **`luma-memory`** tools let you read and record durable
project knowledge. Luma supplies your project, task, session and execution identity — you never
pass those IDs yourself, and you cannot act on a task other than the one you are assigned to.

## When to use

Use this skill on any run where the `luma-tasks` tools are present. If `task_get_current`
returns a task, that is your assignment. If it returns null, you are in a normal chat session —
use the read tools to help the user and only create/modify tasks when they ask.

## Workflow for an assigned task

The board shows **To do**, **Working**, **Needs you** and **Done**. These are presentation groups;
the MCP tools still accept the internal statuses below. Update the real task through the tools,
not only by describing a status in your chat response. The first task message includes additional
instructions, the frozen user specification and acceptance criteria, followed by this workflow.

- **Working:** `IN_PROGRESS`, `TESTING`, `AI_REVIEW` or `DEPLOYING`, matching actual work.
- **Needs you:** call `task_request_review` for a required human decision/approval, or
  `task_report_blocker` for missing information/access. Explain the exact next action. Report
  `FAILED` with a reason when the requested result cannot be delivered.
- **Done:** submit the result and report `COMPLETED` only after scope and verification are
  satisfied, required human approval is granted, and any required deployment is verified.
  Use `DEPLOYED` only with real release and health evidence. A successful runner exit or 100%
  progress does not complete a task. Confirm final status with `task_get_current` before ending.
- Preserve other active chats/tasks. Do not stop unrelated work or create duplicate executions.

1. **Identify the assignment.** Call `task_get_current`. Read its id, title and status.
2. **Read the full specification.** Call `task_get_spec` — read the spec, acceptance criteria,
   and the frozen execution snapshot. The snapshot is the authoritative version for this run;
   later edits by a human do not change your current assignment.
3. **Load project context.** Call `project_get_context` (overview, instructions, architecture,
   infrastructure, repositories) and `memory_search` for relevant prior decisions and lessons.
   Read `task_get_history` to see what previous attempts did.
4. **Understand acceptance criteria.** Restate to yourself exactly what "done" means. If the
   spec is ambiguous in a way you cannot safely resolve, request review instead of guessing.
5. **Start work.** Call `task_update_status` with `IN_PROGRESS`.
6. **Plan**, then implement. Keep changes scoped to the task.
7. **Report meaningful progress** with `task_update_progress` at real milestones (not every
   edit) — include a short note of what is done and what remains.
8. **Record significant technical changes and decisions** in project memory via `memory_add`
   (category `decision` or `lesson`): what changed, why, and alternatives considered. Do not
   store secrets, tokens, keys or credentials in memory, tasks, logs or comments.
9. **Run the appropriate tests.** Then call `task_report_tests` with `passed` and a summary,
   and paste real command output as `evidence`. Never report tests passed without evidence.
10. **Handle blockers.** If you cannot proceed, call `task_report_blocker` and state the exact
    reason and precisely what is required to continue. The task moves to `BLOCKED`.
11. **Request human review when required.** If the task requires human review, or touches
    security, infrastructure, or production, call `task_request_review` (it moves the task to
    `NEEDS_HUMAN_REVIEW`). You cannot approve your own work, and you cannot move a review-gated
    task to `COMPLETED`/`DEPLOYING`/`DEPLOYED` until a human records an approval.
12. **Submit the result.** Call `task_submit_result` with a concise implementation report
    (what you changed, where, how it was verified, branch/PR if any).
13. **Set the final status accurately** with `task_update_status`:
    - `TESTING` / `AI_REVIEW` while verifying,
    - `COMPLETED` only when acceptance criteria are met **and** (if required) a human has
      approved — a successful run is **not** the same as a completed task,
    - `FAILED` if you could not meet the criteria, with a note explaining why.
14. **Record deployment** only with real evidence, via `task_update_status` (DEPLOYING →
    DEPLOYED) plus a result note; never claim a deployment that did not happen.
15. **Capture follow-ups.** Add discovered bugs, improvements, or tech debt as new tasks with
    `task_create` (or to the backlog when available) so they are not lost — without interrupting
    the current task.

## Honesty rules (non-negotiable)

- Never report successful tests, implementation, or deployment without verifiable evidence.
- Never impersonate a human approval or mark review-gated work complete yourself.
- Never widen your own permissions or bypass review/deployment policy.
- A tool error means the change did **not** happen — read the error, fix the cause, retry; do
  not claim success. Status transitions are validated by Luma and may be rejected.
- Keep execution, review and deployment status truthful and independent: a task can be
  `COMPLETED` but not yet `DEPLOYED`.
