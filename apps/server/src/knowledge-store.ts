import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  backlogItemInputSchema, backlogItemUpdateSchema, technicalLogInputSchema, decisionInputSchema, decisionUpdateSchema,
  deploymentInputSchema, approvalRequestSchema, approvalDecisionSchema,
  type BacklogItem, type TechnicalLog, type ArchitectureDecision, type Deployment, type Approval,
} from "@luma/shared";
import { ProjectError } from "./project-store.js";
import type { TaskActor } from "./task-store.js";
import { redactSecrets } from "./redact.js";

const userActor: TaskActor = { kind: "user" };
type KnowledgeChange = { kind: "knowledge.updated"; projectId: string; section: string; id: string };

// Phase 10/11/12 knowledge: backlog, technical logs (append-only), architecture decisions
// (revisioned), deployments (append-only) and approvals (AI requests, human decides). Shares the
// projects.sqlite handle; schema owned by ProjectStore.
export class KnowledgeStore {
  onChange: (change: KnowledgeChange) => void = () => {};
  constructor(private readonly db: Database.Database) {}

  private requireProject(projectId: string): void {
    if (!this.db.prepare("SELECT 1 FROM assistant_projects WHERE id = ?").get(projectId)) throw new ProjectError("Project not found.", 404);
  }
  private notify(projectId: string, section: string, id: string): void { this.onChange({ kind: "knowledge.updated", projectId, section, id }); }
  private like(q?: string): string { return `%${(q || "").toLowerCase().slice(0, 200)}%`; }

  // --- Backlog ----------------------------------------------------------------------------
  private backlogRow(projectId: string, id: string): BacklogItem {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, title, note, priority, repository_id AS repositoryId, status, converted_task_id AS convertedTaskId,
      author_kind AS authorKind, revision, created_at AS createdAt, updated_at AS updatedAt FROM backlog_items WHERE project_id = ? AND id = ?`).get(projectId, id) as BacklogItem | undefined;
    if (!row) throw new ProjectError("Backlog item not found in this project.", 404);
    return row;
  }
  getBacklogItem(projectId: string, id: string): BacklogItem { this.requireProject(projectId); return this.backlogRow(projectId, id); }
  listBacklog(projectId: string, options: { status?: string; query?: string; limit?: number } = {}): BacklogItem[] {
    this.requireProject(projectId);
    const clauses = ["project_id = ?"]; const params: unknown[] = [projectId];
    if (options.status) { clauses.push("status = ?"); params.push(options.status); }
    if (options.query) { clauses.push("(lower(title) LIKE ? OR lower(note) LIKE ?)"); params.push(this.like(options.query), this.like(options.query)); }
    const limit = Number.isFinite(options.limit) ? Math.min(500, Math.max(1, Math.floor(options.limit!))) : 200;
    return (this.db.prepare(`SELECT id FROM backlog_items WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(r => this.backlogRow(projectId, r.id));
  }
  addBacklogItem(projectId: string, input: unknown, actor: TaskActor = userActor): BacklogItem {
    const data = backlogItemInputSchema.parse(input);
    this.requireProject(projectId);
    const id = randomUUID(), now = Date.now();
    this.db.prepare(`INSERT INTO backlog_items (id, project_id, title, note, priority, repository_id, status, converted_task_id, author_kind, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, 1, ?, ?)`).run(id, projectId, data.title, data.note, data.priority, data.repositoryId ?? null, actor.kind, now, now);
    this.notify(projectId, "backlog", id);
    return this.backlogRow(projectId, id);
  }
  updateBacklogItem(projectId: string, id: string, input: unknown): BacklogItem {
    const data = backlogItemUpdateSchema.parse(input);
    this.requireProject(projectId);
    const item = this.db.transaction(() => {
      const before = this.backlogRow(projectId, id);
      if (before.revision !== data.expectedRevision) throw new ProjectError("Backlog item changed in another session. Refresh before saving.", 409);
      this.db.prepare("UPDATE backlog_items SET title = ?, note = ?, priority = ?, repository_id = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?")
        .run(data.title, data.note, data.priority, data.repositoryId ?? null, Date.now(), projectId, id);
      return this.backlogRow(projectId, id);
    }).immediate();
    this.notify(projectId, "backlog", id);
    return item;
  }
  // Convert a backlog item into a task via the provided factory, marking the item converted.
  convertBacklogItem(projectId: string, id: string, createTask: (seed: { title: string; description: string; priority: BacklogItem["priority"]; repositoryId: string | null }) => { id: string }): { backlog: BacklogItem; taskId: string } {
    this.requireProject(projectId);
    return this.db.transaction(() => {
      const before = this.backlogRow(projectId, id);
      if (before.status === "converted") throw new ProjectError("Backlog item is already a task.", 409);
      const task = createTask({ title: before.title, description: before.note, priority: before.priority, repositoryId: before.repositoryId });
      this.db.prepare("UPDATE backlog_items SET status = 'converted', converted_task_id = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?").run(task.id, Date.now(), projectId, id);
      this.notify(projectId, "backlog", id);
      return { backlog: this.backlogRow(projectId, id), taskId: task.id };
    }).immediate();
  }
  dismissBacklogItem(projectId: string, id: string): BacklogItem {
    this.requireProject(projectId); this.backlogRow(projectId, id);
    this.db.prepare("UPDATE backlog_items SET status = 'dismissed', revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?").run(Date.now(), projectId, id);
    this.notify(projectId, "backlog", id);
    return this.backlogRow(projectId, id);
  }

  // --- Technical logs (append-only) -------------------------------------------------------
  addTechnicalLog(projectId: string, input: unknown, actor: TaskActor = userActor): TechnicalLog {
    const data = technicalLogInputSchema.parse(input);
    for (const k of ["previousState", "newState", "reason", "result", "verification", "rollback"] as const) data[k] = redactSecrets(data[k]);
    this.requireProject(projectId);
    const id = randomUUID(), now = Date.now();
    this.db.prepare(`INSERT INTO technical_logs (id, project_id, task_id, repository_id, environment, resource, category, previous_state, new_state, reason, result, verification, rollback, author_kind, session_id, run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, projectId, data.taskId ?? null, data.repositoryId ?? null, data.environment, data.resource, data.category, data.previousState, data.newState, data.reason, data.result, data.verification, data.rollback, actor.kind, actor.sessionId ?? null, actor.runId ?? null, now);
    this.notify(projectId, "technical_log", id);
    return this.technicalLog(projectId, id);
  }
  private technicalLog(projectId: string, id: string): TechnicalLog {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, task_id AS taskId, repository_id AS repositoryId, environment, resource, category, previous_state AS previousState,
      new_state AS newState, reason, result, verification, rollback, author_kind AS authorKind, session_id AS sessionId, run_id AS runId, created_at AS createdAt
      FROM technical_logs WHERE project_id = ? AND id = ?`).get(projectId, id) as TechnicalLog | undefined;
    if (!row) throw new ProjectError("Technical log not found.", 404);
    return row;
  }
  searchTechnicalLogs(projectId: string, options: { query?: string; category?: string; taskId?: string; limit?: number } = {}): TechnicalLog[] {
    this.requireProject(projectId);
    const clauses = ["project_id = ?"]; const params: unknown[] = [projectId];
    if (options.category) { clauses.push("category = ?"); params.push(options.category); }
    if (options.taskId) { clauses.push("task_id = ?"); params.push(options.taskId); }
    if (options.query) { clauses.push("(lower(resource) LIKE ? OR lower(reason) LIKE ? OR lower(new_state) LIKE ? OR lower(previous_state) LIKE ?)"); const q = this.like(options.query); params.push(q, q, q, q); }
    const limit = Number.isFinite(options.limit) ? Math.min(500, Math.max(1, Math.floor(options.limit!))) : 200;
    return (this.db.prepare(`SELECT id FROM technical_logs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(r => this.technicalLog(projectId, r.id));
  }

  // --- Architecture decisions (revisioned) ------------------------------------------------
  private decisionRow(projectId: string, id: string): ArchitectureDecision {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, seq, title, context, decision, reason, alternatives, consequences, related_task_ids AS relatedTaskIds, status,
      author_kind AS authorKind, revision, created_at AS createdAt, updated_at AS updatedAt FROM architecture_decisions WHERE project_id = ? AND id = ?`).get(projectId, id) as (Omit<ArchitectureDecision, "relatedTaskIds"> & { relatedTaskIds: string }) | undefined;
    if (!row) throw new ProjectError("Decision not found.", 404);
    return { ...row, relatedTaskIds: JSON.parse(row.relatedTaskIds) };
  }
  getDecision(projectId: string, id: string): ArchitectureDecision { this.requireProject(projectId); return this.decisionRow(projectId, id); }
  private saveDecisionRevision(decision: ArchitectureDecision, actor: TaskActor): void {
    this.db.prepare("INSERT INTO decision_revisions (id, decision_id, project_id, revision, snapshot, author_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), decision.id, decision.projectId, decision.revision, JSON.stringify(decision), actor.kind, Date.now());
  }
  addDecision(projectId: string, input: unknown, actor: TaskActor = userActor): ArchitectureDecision {
    const data = decisionInputSchema.parse(input);
    this.requireProject(projectId);
    const id = randomUUID(), now = Date.now();
    const decision = this.db.transaction(() => {
      const seq = ((this.db.prepare("SELECT MAX(seq) AS m FROM architecture_decisions WHERE project_id = ?").get(projectId) as { m: number | null }).m ?? 0) + 1;
      this.db.prepare(`INSERT INTO architecture_decisions (id, project_id, seq, title, context, decision, reason, alternatives, consequences, related_task_ids, status, author_kind, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(id, projectId, seq, data.title, data.context, data.decision, data.reason, data.alternatives, data.consequences, JSON.stringify(data.relatedTaskIds), data.status, actor.kind, now, now);
      const created = this.decisionRow(projectId, id);
      this.saveDecisionRevision(created, actor);
      return created;
    }).immediate();
    this.notify(projectId, "decision", id);
    return decision;
  }
  updateDecision(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): ArchitectureDecision {
    const data = decisionUpdateSchema.parse(input);
    this.requireProject(projectId);
    const decision = this.db.transaction(() => {
      const before = this.decisionRow(projectId, id);
      if (before.revision !== data.expectedRevision) throw new ProjectError("Decision changed in another session. Refresh before saving.", 409);
      this.db.prepare(`UPDATE architecture_decisions SET title = ?, context = ?, decision = ?, reason = ?, alternatives = ?, consequences = ?, related_task_ids = ?, status = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?`)
        .run(data.title, data.context, data.decision, data.reason, data.alternatives, data.consequences, JSON.stringify(data.relatedTaskIds), data.status, Date.now(), projectId, id);
      const updated = this.decisionRow(projectId, id);
      this.saveDecisionRevision(updated, actor);
      return updated;
    }).immediate();
    this.notify(projectId, "decision", id);
    return decision;
  }
  searchDecisions(projectId: string, options: { query?: string; status?: string; limit?: number } = {}): ArchitectureDecision[] {
    this.requireProject(projectId);
    const clauses = ["project_id = ?"]; const params: unknown[] = [projectId];
    if (options.status) { clauses.push("status = ?"); params.push(options.status); }
    if (options.query) { clauses.push("(lower(title) LIKE ? OR lower(context) LIKE ? OR lower(decision) LIKE ? OR lower(reason) LIKE ?)"); const q = this.like(options.query); params.push(q, q, q, q); }
    const limit = Number.isFinite(options.limit) ? Math.min(500, Math.max(1, Math.floor(options.limit!))) : 200;
    return (this.db.prepare(`SELECT id FROM architecture_decisions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(r => this.decisionRow(projectId, r.id));
  }

  // --- Deployments (append-only) ----------------------------------------------------------
  recordDeployment(projectId: string, input: unknown, actor: TaskActor = userActor): Deployment {
    const data = deploymentInputSchema.parse(input);
    for (const k of ["result", "healthChecks", "rollbackInfo"] as const) data[k] = redactSecrets(data[k]);
    this.requireProject(projectId);
    const id = randomUUID(), now = Date.now();
    this.db.prepare(`INSERT INTO deployments (id, project_id, task_id, repository_id, environment, commit_hash, version, status, result, health_checks, rollback_info, url, author_kind, session_id, run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, projectId, data.taskId ?? null, data.repositoryId ?? null, data.environment, data.commitHash, data.version, data.status, data.result, data.healthChecks, data.rollbackInfo, data.url, actor.kind, actor.sessionId ?? null, actor.runId ?? null, now);
    this.notify(projectId, "deployment", id);
    return this.deployment(projectId, id);
  }
  private deployment(projectId: string, id: string): Deployment {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, task_id AS taskId, repository_id AS repositoryId, environment, commit_hash AS commitHash, version, status, result,
      health_checks AS healthChecks, rollback_info AS rollbackInfo, url, author_kind AS authorKind, session_id AS sessionId, run_id AS runId, created_at AS createdAt
      FROM deployments WHERE project_id = ? AND id = ?`).get(projectId, id) as Deployment | undefined;
    if (!row) throw new ProjectError("Deployment not found.", 404);
    return row;
  }
  deploymentHistory(projectId: string, options: { taskId?: string; environment?: string; limit?: number } = {}): Deployment[] {
    this.requireProject(projectId);
    const clauses = ["project_id = ?"]; const params: unknown[] = [projectId];
    if (options.taskId) { clauses.push("task_id = ?"); params.push(options.taskId); }
    if (options.environment) { clauses.push("environment = ?"); params.push(options.environment); }
    const limit = Number.isFinite(options.limit) ? Math.min(500, Math.max(1, Math.floor(options.limit!))) : 200;
    return (this.db.prepare(`SELECT id FROM deployments WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(r => this.deployment(projectId, r.id));
  }

  // --- Approvals (AI requests; only a human decides) --------------------------------------
  private approvalRow(projectId: string, id: string): Approval {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, task_id AS taskId, execution_id AS executionId, kind, summary, proposed_action AS proposedAction, task_revision AS taskRevision,
      status, requested_by_kind AS requestedByKind, requested_session_id AS requestedSessionId, requested_run_id AS requestedRunId, note, decided_at AS decidedAt, revision, created_at AS createdAt, updated_at AS updatedAt
      FROM approvals WHERE project_id = ? AND id = ?`).get(projectId, id) as Approval | undefined;
    if (!row) throw new ProjectError("Approval not found.", 404);
    return row;
  }
  getApproval(projectId: string, id: string): Approval { this.requireProject(projectId); return this.approvalRow(projectId, id); }
  requestApproval(projectId: string, input: unknown, actor: TaskActor = userActor): Approval {
    const data = approvalRequestSchema.parse(input);
    data.summary = redactSecrets(data.summary); data.proposedAction = redactSecrets(data.proposedAction);
    this.requireProject(projectId);
    const id = randomUUID(), now = Date.now();
    this.db.prepare(`INSERT INTO approvals (id, project_id, task_id, execution_id, kind, summary, proposed_action, task_revision, status, requested_by_kind, requested_session_id, requested_run_id, note, decided_at, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, '', NULL, 1, ?, ?)`)
      .run(id, projectId, data.taskId ?? null, data.executionId ?? null, data.kind, data.summary, data.proposedAction, data.taskRevision ?? null, actor.kind, actor.sessionId ?? null, actor.runId ?? null, now, now);
    this.notify(projectId, "approval", id);
    return this.approvalRow(projectId, id);
  }
  // Human-only: an AI session may never decide an approval (it requested it).
  decideApproval(projectId: string, id: string, input: unknown, actor: TaskActor = userActor): Approval {
    const data = approvalDecisionSchema.parse(input);
    if (actor.kind !== "user") throw new ProjectError("Only a human can decide an approval.", 403);
    this.requireProject(projectId);
    const approval = this.db.transaction(() => {
      const before = this.approvalRow(projectId, id);
      if (before.status !== "requested") throw new ProjectError("This approval has already been decided.", 409);
      this.db.prepare("UPDATE approvals SET status = ?, note = ?, decided_at = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ?")
        .run(data.decision, data.note, Date.now(), Date.now(), projectId, id);
      return this.approvalRow(projectId, id);
    }).immediate();
    this.notify(projectId, "approval", id);
    return approval;
  }
  listApprovals(projectId: string, options: { status?: string; taskId?: string; limit?: number } = {}): Approval[] {
    this.requireProject(projectId);
    const clauses = ["project_id = ?"]; const params: unknown[] = [projectId];
    if (options.status) { clauses.push("status = ?"); params.push(options.status); }
    if (options.taskId) { clauses.push("task_id = ?"); params.push(options.taskId); }
    const limit = Number.isFinite(options.limit) ? Math.min(500, Math.max(1, Math.floor(options.limit!))) : 200;
    return (this.db.prepare(`SELECT id FROM approvals WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(r => this.approvalRow(projectId, r.id));
  }
}
