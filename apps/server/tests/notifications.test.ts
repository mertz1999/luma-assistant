import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { KnowledgeStore } from "../src/knowledge-store.js";
import { NotificationStore, Notifier } from "../src/notification-store.js";

const human = { kind: "user" as const };
const ai = { kind: "session" as const, sessionId: "s1", runId: "r1" };

function setup() {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  const knowledge = new KnowledgeStore(projects.db);
  const notifications = new NotificationStore(projects.db);
  const delivered: string[] = [];
  const notifier = new Notifier(notifications, knowledge, n => delivered.push(n.kind));
  tasks.onLifecycle = (task, kind, fromStatus) => notifier.fromTaskLifecycle(task, kind, fromStatus);
  knowledge.onChange = change => notifier.fromKnowledge(change.projectId, change.section, change.id);
  const project = projects.createProject({ name: "P", instructions: "", allowAgentMemory: true });
  return { projects, tasks, knowledge, notifications, notifier, delivered, project, close: () => projects.close() };
}

test("notification store dedupes, lists, counts and marks read", () => {
  const h = setup();
  try {
    const first = h.notifications.create({ projectId: h.project.id, kind: "task_failed", title: "x", dedupeKey: "k1" });
    assert.ok(first);
    assert.equal(h.notifications.create({ projectId: h.project.id, kind: "task_failed", title: "x", dedupeKey: "k1" }), null, "duplicate deduped");
    h.notifications.create({ projectId: h.project.id, kind: "task_blocked", title: "y", dedupeKey: "k2" });
    assert.equal(h.notifications.list().length, 2);
    assert.equal(h.notifications.unreadCount(h.project.id), 2);
    h.notifications.markRead(first!.id);
    assert.equal(h.notifications.unreadCount(h.project.id), 1);
    h.notifications.markAllRead();
    assert.equal(h.notifications.unreadCount(), 0);
  } finally { h.close(); }
});

test("task lifecycle generates notifications for terminal/attention states only, once each", () => {
  const h = setup();
  try {
    const task = h.tasks.createTask(h.project.id, { title: "Ship" }, human);
    h.tasks.updateStatus(h.project.id, task.id, { status: "READY" }, human);
    h.tasks.updateStatus(h.project.id, task.id, { status: "QUEUED" }, human);
    h.tasks.updateStatus(h.project.id, task.id, { status: "IN_PROGRESS" }, ai);
    assert.equal(h.notifications.list().length, 0, "no notification for routine transitions");
    h.tasks.reportProgress(h.project.id, task.id, { progress: 50 }, ai);
    assert.equal(h.notifications.list().length, 0, "progress is not a notification");
    h.tasks.reportBlocker(h.project.id, task.id, { blocker: "need creds" }, ai);
    const blocked = h.notifications.list();
    assert.equal(blocked.length, 1); assert.equal(blocked[0].kind, "task_blocked");
    h.tasks.updateStatus(h.project.id, task.id, { status: "IN_PROGRESS" }, ai);
    h.tasks.updateStatus(h.project.id, task.id, { status: "COMPLETED" }, ai);
    assert.ok(h.notifications.list().some(n => n.kind === "task_completed"));
    assert.deepEqual(h.delivered.sort(), ["task_blocked", "task_completed"], "each delivered to Telegram once");
  } finally { h.close(); }
});

test("approval requests and failed deployments raise notifications", () => {
  const h = setup();
  try {
    const task = h.tasks.createTask(h.project.id, { title: "Deploy" }, human);
    h.knowledge.requestApproval(h.project.id, { taskId: task.id, kind: "deployment", summary: "prod" }, ai);
    assert.ok(h.notifications.list().some(n => n.kind === "review_requested"));
    h.knowledge.recordDeployment(h.project.id, { taskId: task.id, environment: "production", status: "failed", result: "healthcheck" }, ai);
    assert.ok(h.notifications.list().some(n => n.kind === "deployment_failed"));
    h.knowledge.recordDeployment(h.project.id, { environment: "staging", status: "succeeded" }, ai);
    assert.equal(h.notifications.list().filter(n => n.kind === "deployment_failed").length, 1, "only failed deployments notify");
  } finally { h.close(); }
});
