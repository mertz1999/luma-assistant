import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  taskInputSchema, taskUpdateSchema, taskReorderSchema, taskCommentSchema, taskArchiveSchema,
  statusUpdateSchema, progressUpdateSchema, blockerReportSchema, reviewRequestSchema, reviewDecisionSchema,
  resultSubmitSchema, testsReportSchema, deploymentStatusUpdateSchema, taskStatusTransitions,
  type Task, type TaskComment, type TaskListFilter, type TaskSpecRevision, type TaskSpecSnapshot, type TaskStatusEvent,
  type TaskStatus, type TaskLifecycleKind,
} from "@luma/shared";
import { ProjectError } from "./project-store.js";
import { redactSecrets } from "./redact.js";

export type TaskActor = { kind: "user" | "session"; sessionId?: string; runId?: string };
const userActor: TaskActor = { kind: "user" };
type TaskChange = { kind: "task.updated"; projectId: string; taskId: string };

// Query layer for the Phase 2 task tables. The schema itself is owned and migrated by
// ProjectStore (same data/projects.sqlite handle), so this class receives that db directly.
export class TaskStore {
  onChange: (change: TaskChange) => void = () => {};
  onLifecycle: (task: Task, kind: TaskLifecycleKind, fromStatus: TaskStatus | null) => void = () => {};

  constructor(private readonly db: Database.Database) {}

  private requireProject(projectId: string): void {
    if (!this.db.prepare("SELECT 1 FROM assistant_projects WHERE id = ?").get(projectId)) throw new ProjectError("Project not found.", 404);
  }

  private dependenciesOf(taskId: string): string[] {
    return (this.db.prepare("SELECT depends_on_task_id AS id FROM task_dependencies WHERE task_id = ?").all(taskId) as Array<{ id: string }>).map(row => row.id);
  }

  private taskRow(projectId: string, id: string): Task {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, repository_id AS repositoryId, seq, title, description, spec, acceptance_criteria AS acceptanceCriteria, system_prompt AS systemPrompt,
      priority, status, review_status AS reviewStatus, deployment_status AS deploymentStatus, assigned_runner AS assignedRunner, model, reasoning_effort AS reasoningEffort,
      execution_environment AS executionEnvironment, scheduled_start_at AS scheduledStartAt, deadline_at AS deadlineAt, max_execution_ms AS maxExecutionMs, max_attempts AS maxAttempts,
      requires_human_review AS requiresHumanReview, requires_deployment AS requiresDeployment, progress, blocker, git_branch AS gitBranch, pull_request AS pullRequest,
      order_key AS orderKey, spec_revision AS specRevision, active_snapshot_id AS activeSnapshotId, archived_at AS archivedAt, cancelled_at AS cancelledAt,
      revision, created_at AS createdAt, updated_at AS updatedAt
      FROM tasks WHERE project_id = ? AND id = ?`).get(projectId, id) as (Record<string, any>) | undefined;
    if (!row) throw new ProjectError("Task not found in this project.", 404);
    return {
      ...(row as Task),
      requiresHumanReview: Boolean(row.requiresHumanReview), requiresDeployment: Boolean(row.requiresDeployment),
      dependencies: this.dependenciesOf(id),
    };
  }

  getTask(projectId: string, id: string): Task { this.requireProject(projectId); return this.taskRow(projectId, id); }

  listTasks(projectId: string, filter: TaskListFilter = {}): Task[] {
    this.requireProject(projectId);
    const clauses: string[] = ["project_id = ?"];
    const params: unknown[] = [projectId];
    if (!filter.includeArchived) clauses.push("archived_at IS NULL");
    if (!filter.includeCancelled) clauses.push("status != 'CANCELLED'");
    if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
    if (filter.priority) { clauses.push("priority = ?"); params.push(filter.priority); }
    if (filter.repositoryId) { clauses.push("repository_id = ?"); params.push(filter.repositoryId); }
    if (filter.assignedRunner) { clauses.push("assigned_runner = ?"); params.push(filter.assignedRunner); }
    if (filter.query) { const q = `%${filter.query.toLowerCase().slice(0, 200)}%`; clauses.push("(lower(title) LIKE ? OR lower(spec) LIKE ? OR lower(description) LIKE ?)"); params.push(q, q, q); }
    const limit = Number.isFinite(filter.limit) ? Math.min(500, Math.max(1, Math.floor(filter.limit!))) : 200;
    const offset = Number.isFinite(filter.offset) ? Math.max(0, Math.floor(filter.offset!)) : 0;
    const rows = this.db.prepare(`SELECT id FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY order_key ASC, created_at ASC, id LIMIT ? OFFSET ?`).all(...params, limit, offset) as Array<{ id: string }>;
    return rows.map(row => this.taskRow(projectId, row.id));
  }

  private assertDependencies(projectId: string, taskId: string | null, ids: string[]): string[] {
    const unique = [...new Set(ids)];
    for (const depId of unique) {
      if (depId === taskId) throw new ProjectError("A task cannot depend on itself.", 400);
      const dep = this.db.prepare("SELECT id FROM tasks WHERE project_id = ? AND id = ?").get(projectId, depId);
      if (!dep) throw new ProjectError(`Dependency task ${depId} not found in this project.`, 400);
      if (taskId && this.hasDependencyPath(depId, taskId)) throw new ProjectError("That dependency would create a cycle.", 400);
    }
    return unique;
  }

  private hasDependencyPath(from: string, target: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const current = stack.pop()!;
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of this.dependenciesOf(current)) stack.push(next);
    }
    return false;
  }

  private writeDependencies(projectId: string, taskId: string, ids: string[]): void {
    const resolved = this.assertDependencies(projectId, taskId, ids);
    this.db.prepare("DELETE FROM task_dependencies WHERE task_id = ?").run(taskId);
    const insert = this.db.prepare("INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)");
    for (const depId of resolved) insert.run(taskId, depId);
  }

  private recordSpecRevision(task: Task, revision: number, reason: string, actor: TaskActor): void {
    this.db.prepare(`INSERT INTO task_spec_revisions (id, task_id, project_id, revision, title, description, spec, acceptance_criteria, priority, reason, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), task.id, task.projectId, revision, task.title, task.description, task.spec, task.acceptanceCriteria, task.priority, reason, JSON.stringify(actor), Date.now());
  }

  createTask(projectId: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = taskInputSchema.parse(input);
    this.requireProject(projectId);
    if (data.repositoryId && !this.db.prepare("SELECT 1 FROM project_repositories WHERE project_id = ? AND id = ? AND deleted_at IS NULL").get(projectId, data.repositoryId))
      throw new ProjectError("Repository not found in this project.", 400);
    const id = randomUUID(), now = Date.now();
    const task = this.db.transaction(() => {
      const seq = ((this.db.prepare("SELECT MAX(seq) AS m FROM tasks WHERE project_id = ?").get(projectId) as { m: number | null }).m ?? 0) + 1;
      const maxOrder = (this.db.prepare("SELECT MAX(order_key) AS m FROM tasks WHERE project_id = ?").get(projectId) as { m: number | null }).m ?? 0;
      this.db.prepare(`INSERT INTO tasks (id, project_id, repository_id, seq, title, description, spec, acceptance_criteria, system_prompt, priority, status, review_status, deployment_status,
        assigned_runner, model, reasoning_effort, execution_environment, scheduled_start_at, deadline_at, max_execution_ms, max_attempts, requires_human_review, requires_deployment,
        progress, blocker, git_branch, pull_request, order_key, spec_revision, active_snapshot_id, archived_at, cancelled_at, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'BACKLOG', 'NONE', 'NONE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, 1, NULL, NULL, NULL, 1, ?, ?)`)
        .run(id, projectId, data.repositoryId ?? null, seq, data.title, data.description, data.spec, data.acceptanceCriteria, data.systemPrompt, data.priority,
          data.assignedRunner, data.model, data.reasoningEffort, data.executionEnvironment, data.scheduledStartAt ?? null, data.deadlineAt ?? null,
          data.maxExecutionMs ?? null, data.maxAttempts, Number(data.requiresHumanReview), Number(data.requiresDeployment), maxOrder + 1, now, now);
      this.writeDependencies(projectId, id, data.dependencies);
      const created = this.taskRow(projectId, id);
      this.recordSpecRevision(created, 1, "Task created.", actor);
      this.recordEvent(created, "create", null, "Task created.", actor);
      return created;
    }).immediate();
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    return task;
  }

  updateTask(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = taskUpdateSchema.parse(input);
    this.requireProject(projectId);
    const task = this.db.transaction(() => {
      const before = this.taskRow(projectId, id);
      if (before.revision !== data.expectedRevision) throw new ProjectError("Task changed in another session. Refresh before saving.", 409);
      if (before.archivedAt !== null) throw new ProjectError("Restore this task before editing it.", 409);
      const specChanged = before.title !== data.title || before.description !== data.description || before.spec !== data.spec
        || before.acceptanceCriteria !== data.acceptanceCriteria || before.priority !== data.priority || before.systemPrompt !== data.systemPrompt;
      const specRevision = specChanged ? before.specRevision + 1 : before.specRevision;
      const now = Date.now();
      this.db.prepare(`UPDATE tasks SET repository_id = ?, title = ?, description = ?, spec = ?, acceptance_criteria = ?, system_prompt = ?, priority = ?, assigned_runner = ?, model = ?,
        reasoning_effort = ?, execution_environment = ?, scheduled_start_at = ?, deadline_at = ?, max_execution_ms = ?, max_attempts = ?, requires_human_review = ?,
        requires_deployment = ?, spec_revision = ?, review_status = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?`)
        .run(data.repositoryId ?? null, data.title, data.description, data.spec, data.acceptanceCriteria, data.systemPrompt, data.priority, data.assignedRunner, data.model,
          data.reasoningEffort, data.executionEnvironment, data.scheduledStartAt ?? null, data.deadlineAt ?? null, data.maxExecutionMs ?? null, data.maxAttempts,
          Number(data.requiresHumanReview), Number(data.requiresDeployment), specRevision, specChanged && before.reviewStatus === "APPROVED" ? "NONE" : before.reviewStatus, now, projectId, id);
      this.writeDependencies(projectId, id, data.dependencies);
      const updated = this.taskRow(projectId, id);
      if (specChanged) this.recordSpecRevision(updated, specRevision, data.reason, actor);
      return updated;
    }).immediate();
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    return task;
  }

  reorderTask(projectId: string, id: string, input: unknown): Task {
    const data = taskReorderSchema.parse(input);
    this.requireProject(projectId);
    const task = this.db.transaction(() => {
      this.taskRow(projectId, id);
      const ordered = this.db.prepare("SELECT id, order_key AS orderKey FROM tasks WHERE project_id = ? AND id != ? ORDER BY order_key ASC").all(projectId, id) as Array<{ id: string; orderKey: number }>;
      let newKey: number;
      if (!data.afterTaskId) newKey = (ordered[0]?.orderKey ?? 1) - 1;
      else {
        const index = ordered.findIndex(row => row.id === data.afterTaskId);
        if (index === -1) throw new ProjectError("Cannot reorder after an unknown task.", 400);
        const after = ordered[index].orderKey, next = ordered[index + 1]?.orderKey;
        newKey = next === undefined ? after + 1 : (after + next) / 2;
      }
      this.db.prepare("UPDATE tasks SET order_key = ?, updated_at = ? WHERE project_id = ? AND id = ?").run(newKey, Date.now(), projectId, id);
      return this.taskRow(projectId, id);
    }).immediate();
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    return task;
  }

  duplicateTask(projectId: string, id: string, actor: TaskActor = userActor): Task {
    this.requireProject(projectId);
    const source = this.taskRow(projectId, id);
    return this.createTask(projectId, {
      title: `${source.title} (copy)`, description: source.description, spec: source.spec, acceptanceCriteria: source.acceptanceCriteria,
      priority: source.priority, repositoryId: source.repositoryId, assignedRunner: source.assignedRunner, model: source.model,
      reasoningEffort: source.reasoningEffort, executionEnvironment: source.executionEnvironment, maxAttempts: source.maxAttempts,
      requiresHumanReview: source.requiresHumanReview, requiresDeployment: source.requiresDeployment, dependencies: source.dependencies,
    }, actor);
  }

  archiveTask(projectId: string, id: string, input: unknown): Task { return this.setArchived(projectId, id, input, true); }
  unarchiveTask(projectId: string, id: string, input: unknown): Task { return this.setArchived(projectId, id, input, false); }
  private setArchived(projectId: string, id: string, input: unknown, archived: boolean): Task {
    const data = taskArchiveSchema.parse(input);
    this.requireProject(projectId);
    const task = this.db.transaction(() => {
      const before = this.taskRow(projectId, id);
      if (before.revision !== data.expectedRevision) throw new ProjectError("Task changed in another session. Refresh before saving.", 409);
      const updated = this.db.prepare("UPDATE tasks SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? AND revision = ?")
        .run(archived ? Date.now() : null, Date.now(), projectId, id, data.expectedRevision);
      if (!updated.changes) throw new ProjectError("Task changed in another session. Refresh before saving.", 409);
      return this.taskRow(projectId, id);
    }).immediate();
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    return task;
  }

  cancelTask(projectId: string, id: string, input: unknown): Task {
    const data = taskArchiveSchema.parse(input);
    this.requireProject(projectId);
    const task = this.db.transaction(() => {
      const before = this.taskRow(projectId, id);
      if (before.revision !== data.expectedRevision) throw new ProjectError("Task changed in another session. Refresh before saving.", 409);
      if (before.status === "IN_PROGRESS" || before.status === "DEPLOYING") throw new ProjectError("Stop the running execution before cancelling this task.", 409);
      const now = Date.now();
      this.db.prepare("UPDATE tasks SET status = 'CANCELLED', cancelled_at = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?").run(now, now, projectId, id);
      const after = this.taskRow(projectId, id);
      this.recordEvent(after, "status", before.status, "Task cancelled.", { kind: "user" });
      return after;
    }).immediate();
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    return task;
  }

  // --- Phase 3: AI-managed lifecycle ------------------------------------------------------
  private recordEvent(task: Task, kind: TaskLifecycleKind, fromStatus: TaskStatus | null, note: string, actor: TaskActor): void {
    this.db.prepare(`INSERT INTO task_status_history (id, task_id, project_id, kind, from_status, to_status, review_status, deployment_status, progress, note, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), task.id, task.projectId, kind, fromStatus, task.status, task.reviewStatus, task.deploymentStatus, task.progress, redactSecrets(note), JSON.stringify(actor), Date.now());
  }

  private assertTransition(from: TaskStatus, to: TaskStatus): void {
    if (from === to) return;
    if (!taskStatusTransitions[from]?.includes(to)) throw new ProjectError(`Cannot move task from ${from} to ${to}.`, 409);
  }

  // The AI (session actor) may not cancel a task, nor complete/deploy one that requires human
  // review before that review has actually been granted by a human. It can only request review.
  private assertStatusPermission(task: Task, target: TaskStatus, actor: TaskActor): void {
    if (actor.kind !== "session") return;
    if (target === "CANCELLED") throw new ProjectError("Only a human can cancel a task.", 403);
    if (["COMPLETED", "DEPLOYING", "DEPLOYED"].includes(target) && task.requiresHumanReview && task.reviewStatus !== "APPROVED")
      throw new ProjectError("This task requires human review before completion or deployment. Request review (NEEDS_HUMAN_REVIEW) instead.", 403);
    if (target === "COMPLETED" && task.requiresDeployment && task.deploymentStatus !== "DEPLOYED")
      throw new ProjectError("This task requires a verified deployment before Done. Report DEPLOYED with evidence, or request review/report a blocker.", 409);
  }

  private lifecycle(projectId: string, id: string, actor: TaskActor, mutate: (before: Task) => { note: string; kind: TaskLifecycleKind; fromStatus: TaskStatus | null }, allowInactive = false): Task {
    this.requireProject(projectId);
    const outcome = this.db.transaction(() => {
      const before = this.taskRow(projectId, id);
      if (!allowInactive && (before.status === "CANCELLED" || before.archivedAt !== null)) throw new ProjectError("This task is cancelled or archived and cannot change state.", 409);
      const { note, kind, fromStatus } = mutate(before);
      const after = this.taskRow(projectId, id);
      this.recordEvent(after, kind, fromStatus, note, actor);
      return { after, kind, fromStatus };
    }).immediate();
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    this.onLifecycle(outcome.after, outcome.kind, outcome.fromStatus);
    return outcome.after;
  }

  private bump(projectId: string, id: string, sets: Record<string, unknown>): void {
    const keys = Object.keys(sets);
    this.db.prepare(`UPDATE tasks SET ${keys.map(k => `${k} = ?`).join(", ")}, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?`)
      .run(...keys.map(k => sets[k]), Date.now(), projectId, id);
  }

  updateStatus(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = statusUpdateSchema.parse(input);
    // A human can explicitly reopen any task for another run. AI lifecycle rules
    // remain unchanged, and executions/leases are never cancelled or released here.
    const resetReady = actor.kind === "user" && data.status === "READY";
    return this.lifecycle(projectId, id, actor, before => {
      if (!resetReady) this.assertTransition(before.status, data.status);
      this.assertStatusPermission(before, data.status, actor);
      const sets: Record<string, unknown> = { status: data.status };
      if (data.status !== "BLOCKED") sets.blocker = null;
      if (before.status === "QUEUED" && data.status === "IN_PROGRESS") sets.progress = 0;
      if (resetReady) {
        sets.progress = 0;
        sets.review_status = "NONE";
        sets.cancelled_at = null;
        sets.archived_at = null;
      }
      this.bump(projectId, id, sets);
      return { note: data.note || (resetReady ? "Returned to READY for another run." : ""), kind: "status", fromStatus: before.status };
    }, resetReady);
  }

  reportProgress(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = progressUpdateSchema.parse(input);
    return this.lifecycle(projectId, id, actor, before => {
      this.bump(projectId, id, { progress: data.progress });
      return { note: data.note, kind: "progress", fromStatus: before.status };
    });
  }

  reportBlocker(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = blockerReportSchema.parse(input);
    return this.lifecycle(projectId, id, actor, before => {
      this.assertTransition(before.status, "BLOCKED");
      this.bump(projectId, id, { status: "BLOCKED", blocker: data.blocker });
      return { note: data.note || data.blocker, kind: "blocker", fromStatus: before.status };
    });
  }

  requestReview(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = reviewRequestSchema.parse(input);
    return this.lifecycle(projectId, id, actor, before => {
      this.assertTransition(before.status, "NEEDS_HUMAN_REVIEW");
      this.bump(projectId, id, { status: "NEEDS_HUMAN_REVIEW", review_status: "REQUESTED" });
      return { note: `[${data.kind}] ${data.note}`.trim(), kind: "review_request", fromStatus: before.status };
    });
  }

  // Human-only: an AI session may never record an approval/rejection on its own task.
  recordReviewDecision(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = reviewDecisionSchema.parse(input);
    if (actor.kind !== "user") throw new ProjectError("Only a human can approve, reject or request changes on a review.", 403);
    return this.lifecycle(projectId, id, actor, before => {
      if (data.expectedRevision !== undefined && data.expectedRevision !== before.revision)
        throw new ProjectError("Task changed in another session. Refresh before reviewing.", 409);
      const sets: Record<string, unknown> = { review_status: data.decision };
      if (data.finish && data.decision === "APPROVED" && (!before.requiresDeployment || before.deploymentStatus === "DEPLOYED" || before.status === "DEPLOYED")) {
        const status = before.status === "DEPLOYED" ? "DEPLOYED" : "COMPLETED";
        this.assertTransition(before.status, status);
        sets.status = status; sets.progress = 100; sets.blocker = null;
      }
      this.bump(projectId, id, sets);
      if (data.decision === "CHANGES_REQUESTED" && taskStatusTransitions[before.status]?.includes("CHANGES_REQUESTED")) this.bump(projectId, id, { status: "CHANGES_REQUESTED" });
      return { note: data.note, kind: "review_decision", fromStatus: before.status };
    });
  }

  submitResult(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = resultSubmitSchema.parse(input);
    return this.lifecycle(projectId, id, actor, before => {
      if (data.status) { this.assertTransition(before.status, data.status); this.assertStatusPermission(before, data.status, actor); this.bump(projectId, id, { status: data.status }); }
      return { note: `${data.summary}${data.note ? `\n\n${data.note}` : ""}`, kind: "result", fromStatus: before.status };
    });
  }

  reportTests(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = testsReportSchema.parse(input);
    return this.lifecycle(projectId, id, actor, before => ({
      note: `tests ${data.passed ? "PASSED" : "FAILED"}: ${data.summary}${data.evidence ? `\n\nEvidence:\n${data.evidence}` : ""}`,
      kind: "tests", fromStatus: before.status,
    }));
  }

  setDeploymentStatus(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Task {
    const data = deploymentStatusUpdateSchema.parse(input);
    return this.lifecycle(projectId, id, actor, before => {
      this.bump(projectId, id, { deployment_status: data.deploymentStatus });
      return { note: data.note, kind: "deployment", fromStatus: before.status };
    });
  }

  statusHistory(projectId: string, id: string): TaskStatusEvent[] {
    this.requireProject(projectId);
    this.taskRow(projectId, id);
    return (this.db.prepare(`SELECT id, task_id AS taskId, project_id AS projectId, kind, from_status AS fromStatus, to_status AS toStatus, review_status AS reviewStatus,
      deployment_status AS deploymentStatus, progress, note, actor, created_at AS createdAt
      FROM task_status_history WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC`).all(projectId, id) as Array<Record<string, any>>)
      .map(row => ({ ...(row as TaskStatusEvent), actor: JSON.parse(row.actor) }));
  }

  // Freeze the current specification when execution begins so later edits do not silently
  // change an active assignment. Used by the orchestrator (Phase 4).
  snapshotSpecification(projectId: string, id: string): TaskSpecSnapshot {
    this.requireProject(projectId);
    return this.db.transaction(() => {
      const task = this.taskRow(projectId, id);
      const snapshotId = randomUUID();
      this.db.prepare(`INSERT INTO task_spec_snapshots (id, task_id, project_id, spec_revision, title, description, spec, acceptance_criteria, priority, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(snapshotId, id, projectId, task.specRevision, task.title, task.description, task.spec, task.acceptanceCriteria, task.priority, Date.now());
      this.db.prepare("UPDATE tasks SET active_snapshot_id = ? WHERE project_id = ? AND id = ?").run(snapshotId, projectId, id);
      return this.getSnapshot(projectId, snapshotId);
    }).immediate();
  }

  getSnapshot(projectId: string, snapshotId: string): TaskSpecSnapshot {
    const row = this.db.prepare(`SELECT id, task_id AS taskId, project_id AS projectId, spec_revision AS specRevision, title, description, spec, acceptance_criteria AS acceptanceCriteria, priority, created_at AS createdAt
      FROM task_spec_snapshots WHERE project_id = ? AND id = ?`).get(projectId, snapshotId) as TaskSpecSnapshot | undefined;
    if (!row) throw new ProjectError("Specification snapshot not found.", 404);
    return row;
  }

  specHistory(projectId: string, id: string): TaskSpecRevision[] {
    this.requireProject(projectId);
    this.taskRow(projectId, id);
    return (this.db.prepare(`SELECT id, task_id AS taskId, project_id AS projectId, revision, title, description, spec, acceptance_criteria AS acceptanceCriteria, priority, reason, actor, created_at AS createdAt
      FROM task_spec_revisions WHERE project_id = ? AND task_id = ? ORDER BY revision DESC`).all(projectId, id) as Array<Record<string, any>>)
      .map(row => ({ ...(row as TaskSpecRevision), actor: JSON.parse(row.actor) }));
  }

  addComment(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): TaskComment {
    const data = taskCommentSchema.parse(input);
    this.requireProject(projectId);
    this.taskRow(projectId, id);
    const commentId = randomUUID(), now = Date.now();
    this.db.prepare("INSERT INTO task_comments (id, task_id, project_id, author_kind, session_id, run_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(commentId, id, projectId, actor.kind, actor.sessionId ?? null, actor.runId ?? null, redactSecrets(data.body), now);
    this.onChange({ kind: "task.updated", projectId, taskId: id });
    return this.listComments(projectId, id).find(comment => comment.id === commentId)!;
  }

  listComments(projectId: string, id: string): TaskComment[] {
    this.requireProject(projectId);
    this.taskRow(projectId, id);
    return (this.db.prepare(`SELECT id, task_id AS taskId, project_id AS projectId, author_kind AS authorKind, session_id AS sessionId, run_id AS runId, body, created_at AS createdAt
      FROM task_comments WHERE project_id = ? AND task_id = ? ORDER BY created_at ASC, id`).all(projectId, id)) as TaskComment[];
  }
}
