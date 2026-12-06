import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { executionConfigSchema, type ExecutionConfig, type TaskExecution, type ExecutionStatus } from "@luma/shared";
import { ProjectError } from "./project-store.js";

const CONFIG_KEY = "execution";
const ACTIVE: ExecutionStatus[] = ["queued", "running"];

export type NewExecution = {
  taskId: string; projectId: string; attempt: number;
  runner: TaskExecution["runner"]; model: string; reasoningEffort: string; environment: "desktop" | "cloud";
  snapshotId: string | null; branch: string | null; worktreePath: string | null;
  leaseOwner: string; leaseMs: number;
};

// Query layer for orchestrator config, task executions and resource locks. Schema is owned by
// ProjectStore (same projects.sqlite handle).
export class OrchestratorStore {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  getConfig(): ExecutionConfig {
    const row = this.db.prepare("SELECT value FROM task_system_config WHERE key = ?").get(CONFIG_KEY) as { value: string } | undefined;
    return executionConfigSchema.parse(row ? JSON.parse(row.value) : {});
  }
  setConfig(input: unknown): ExecutionConfig {
    const current = this.getConfig();
    const merged = executionConfigSchema.parse({ ...current, ...(input as Record<string, unknown>) });
    this.db.prepare("INSERT INTO task_system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(CONFIG_KEY, JSON.stringify(merged), this.now());
    return merged;
  }

  private row(id: string): TaskExecution {
    const r = this.db.prepare(`SELECT id, task_id AS taskId, project_id AS projectId, attempt, runner, model, reasoning_effort AS reasoningEffort, environment,
      status, run_id AS runId, session_id AS sessionId, snapshot_id AS snapshotId, branch, worktree_path AS worktreePath,
      lease_owner AS leaseOwner, lease_expires_at AS leaseExpiresAt, heartbeat_at AS heartbeatAt, started_at AS startedAt, finished_at AS finishedAt,
      error, result_summary AS resultSummary, created_at AS createdAt, updated_at AS updatedAt FROM task_executions WHERE id = ?`).get(id) as TaskExecution | undefined;
    if (!r) throw new ProjectError("Execution not found.", 404);
    return r;
  }
  getExecution(id: string): TaskExecution { return this.row(id); }
  getExecutionByRunId(runId: string): TaskExecution | null {
    const r = this.db.prepare("SELECT id FROM task_executions WHERE run_id = ?").get(runId) as { id: string } | undefined;
    return r ? this.row(r.id) : null;
  }

  listExecutions(filter: { taskId?: string; projectId?: string; status?: ExecutionStatus; limit?: number } = {}): TaskExecution[] {
    const clauses: string[] = []; const params: unknown[] = [];
    if (filter.taskId) { clauses.push("task_id = ?"); params.push(filter.taskId); }
    if (filter.projectId) { clauses.push("project_id = ?"); params.push(filter.projectId); }
    if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Number.isFinite(filter.limit) ? Math.min(500, Math.max(1, Math.floor(filter.limit!))) : 200;
    return (this.db.prepare(`SELECT id FROM task_executions ${where} ORDER BY created_at DESC, id LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(x => this.row(x.id));
  }

  activeExecutions(): TaskExecution[] {
    return (this.db.prepare(`SELECT id FROM task_executions WHERE status IN (${ACTIVE.map(() => "?").join(",")})`).all(...ACTIVE) as Array<{ id: string }>).map(x => this.row(x.id));
  }

  hasActiveExecution(taskId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_executions WHERE task_id = ? AND status IN (${ACTIVE.map(() => "?").join(",")})`).get(taskId, ...ACTIVE));
  }

  // Atomically reserve a task: refuses if any active (queued/running) execution already exists
  // for it, which is the lease that prevents duplicate execution. Returns null if already claimed.
  claim(details: NewExecution): TaskExecution | null {
    const now = this.now();
    return this.db.transaction(() => {
      if (this.hasActiveExecution(details.taskId)) return null;
      const id = randomUUID();
      this.db.prepare(`INSERT INTO task_executions (id, task_id, project_id, attempt, runner, model, reasoning_effort, environment, status, run_id, session_id,
        snapshot_id, branch, worktree_path, lease_owner, lease_expires_at, heartbeat_at, started_at, finished_at, error, result_summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`)
        .run(id, details.taskId, details.projectId, details.attempt, details.runner, details.model, details.reasoningEffort, details.environment,
          details.snapshotId, details.branch, details.worktreePath, details.leaseOwner, now + details.leaseMs, now, now, now, now);
      return this.row(id);
    }).immediate();
  }

  update(id: string, sets: Record<string, unknown>): TaskExecution {
    const keys = Object.keys(sets);
    if (keys.length) this.db.prepare(`UPDATE task_executions SET ${keys.map(k => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...keys.map(k => sets[k]), this.now(), id);
    return this.row(id);
  }

  heartbeat(id: string, leaseMs: number): void {
    const now = this.now();
    this.db.prepare("UPDATE task_executions SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?").run(now, now + leaseMs, now, id);
  }

  finish(id: string, status: ExecutionStatus, extra: { error?: string | null; resultSummary?: string | null } = {}): TaskExecution {
    const exec = this.update(id, { status, finished_at: this.now(), error: extra.error ?? null, result_summary: extra.resultSummary ?? null });
    this.releaseLocks(id);
    return exec;
  }

  // Running executions whose lease has expired (the worker/process is presumed gone).
  staleExecutions(now: number): TaskExecution[] {
    return (this.db.prepare("SELECT id FROM task_executions WHERE status = 'running' AND lease_expires_at < ?").all(now) as Array<{ id: string }>).map(x => this.row(x.id));
  }

  acquireLock(key: string, holderExecutionId: string, projectId: string | null, expiresAt: number): boolean {
    const now = this.now();
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT holder_execution_id AS holder, expires_at AS expiresAt FROM resource_locks WHERE key = ?").get(key) as { holder: string; expiresAt: number } | undefined;
      if (existing && existing.holder !== holderExecutionId && existing.expiresAt > now) return false;
      this.db.prepare("INSERT INTO resource_locks (id, project_id, key, holder_execution_id, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET holder_execution_id = excluded.holder_execution_id, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at")
        .run(randomUUID(), projectId, key, holderExecutionId, now, expiresAt);
      return true;
    }).immediate();
  }
  releaseLocks(holderExecutionId: string): void { this.db.prepare("DELETE FROM resource_locks WHERE holder_execution_id = ?").run(holderExecutionId); }
}
