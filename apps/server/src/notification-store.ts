import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { Notification, NotificationInput, NotificationKind, Task, TaskLifecycleKind } from "@luma/shared";
import type { KnowledgeStore } from "./knowledge-store.js";

type NotificationChange = { kind: "notification.created"; notification: Notification };

// In-app notifications with dedupe. Phase 14.
export class NotificationStore {
  onChange: (change: NotificationChange) => void = () => {};
  constructor(private readonly db: Database.Database) {}

  private row(id: string): Notification {
    const r = this.db.prepare(`SELECT id, project_id AS projectId, task_id AS taskId, kind, title, body, link, status, dedupe_key AS dedupeKey, created_at AS createdAt, read_at AS readAt
      FROM notifications WHERE id = ?`).get(id) as Notification | undefined;
    if (!r) throw new Error("Notification not found.");
    return r;
  }

  // Returns the created notification, or null when a prior notification with the same dedupe key
  // already exists (prevents duplicate alerts for the same event).
  create(input: NotificationInput): Notification | null {
    const id = randomUUID();
    const result = this.db.prepare(`INSERT OR IGNORE INTO notifications (id, project_id, task_id, kind, title, body, link, status, dedupe_key, created_at, read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?, NULL)`)
      .run(id, input.projectId ?? null, input.taskId ?? null, input.kind, input.title, input.body ?? "", input.link ?? "", input.dedupeKey ?? null, Date.now());
    if (!result.changes) return null; // deduped
    const notification = this.row(id);
    this.onChange({ kind: "notification.created", notification });
    return notification;
  }

  list(options: { projectId?: string; status?: string; limit?: number } = {}): Notification[] {
    const clauses: string[] = []; const params: unknown[] = [];
    if (options.projectId) { clauses.push("project_id = ?"); params.push(options.projectId); }
    if (options.status) { clauses.push("status = ?"); params.push(options.status); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Number.isFinite(options.limit) ? Math.min(500, Math.max(1, Math.floor(options.limit!))) : 100;
    return (this.db.prepare(`SELECT id FROM notifications ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit) as Array<{ id: string }>).map(x => this.row(x.id));
  }
  unreadCount(projectId?: string): number {
    const row = projectId
      ? this.db.prepare("SELECT COUNT(*) c FROM notifications WHERE status = 'unread' AND project_id = ?").get(projectId)
      : this.db.prepare("SELECT COUNT(*) c FROM notifications WHERE status = 'unread'").get();
    return (row as { c: number }).c;
  }
  markRead(id: string): void { this.db.prepare("UPDATE notifications SET status = 'read', read_at = ? WHERE id = ?").run(Date.now(), id); }
  markAllRead(projectId?: string): void {
    if (projectId) this.db.prepare("UPDATE notifications SET status = 'read', read_at = ? WHERE status = 'unread' AND project_id = ?").run(Date.now(), projectId);
    else this.db.prepare("UPDATE notifications SET status = 'read', read_at = ? WHERE status = 'unread'").run(Date.now());
  }
}

const STATUS_NOTIFICATION: Partial<Record<string, NotificationKind>> = {
  COMPLETED: "task_completed", DEPLOYED: "task_deployed", FAILED: "task_failed", BLOCKED: "task_blocked", NEEDS_HUMAN_REVIEW: "review_requested",
};

// Maps lifecycle + knowledge events to notifications. Wired to the stores in index.ts; an
// optional `deliver` fans the same notification out to Telegram (best effort).
export class Notifier {
  constructor(private readonly store: NotificationStore, private readonly knowledge: KnowledgeStore, private readonly deliver: (n: Notification) => void = () => {}) {}

  private emit(input: NotificationInput): void {
    const notification = this.store.create(input);
    if (notification) try { this.deliver(notification); } catch { /* delivery is best effort */ }
  }

  fromTaskLifecycle(task: Task, _kind: TaskLifecycleKind, fromStatus: string | null): void {
    if (task.status === fromStatus) return; // status did not change
    const notificationKind = STATUS_NOTIFICATION[task.status];
    if (!notificationKind) return;
    this.emit({
      projectId: task.projectId, taskId: task.id, kind: notificationKind,
      title: `Task #${task.seq}: ${task.title}`,
      body: `${task.status}${task.blocker ? ` — ${task.blocker}` : ""}`,
      link: `/tasks/${task.id}`,
      dedupeKey: `task:${task.id}:${task.status}:${task.revision}`,
    });
  }

  fromKnowledge(projectId: string, section: string, id: string): void {
    if (section === "approval") {
      const a = this.knowledge.getApproval(projectId, id);
      if (a.status === "requested") this.emit({ projectId, taskId: a.taskId, kind: "review_requested", title: `Review requested: ${a.kind}`, body: a.summary, link: a.taskId ? `/tasks/${a.taskId}` : "/review", dedupeKey: `approval:${id}` });
    } else if (section === "deployment") {
      const d = this.knowledge.deploymentHistory(projectId, { limit: 50 }).find(dep => dep.id === id);
      if (d && d.status === "failed") this.emit({ projectId, taskId: d.taskId, kind: "deployment_failed", title: `Deployment failed: ${d.environment}`, body: d.result || d.commitHash, link: d.taskId ? `/tasks/${d.taskId}` : "/deployments", dedupeKey: `deployment:${id}` });
    }
  }
}
