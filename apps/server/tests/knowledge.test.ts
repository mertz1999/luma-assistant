import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore, ProjectError } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { KnowledgeStore } from "../src/knowledge-store.js";

const status = (code: number) => (error: unknown) => error instanceof ProjectError && error.status === code;
const ai = { kind: "session" as const, sessionId: "s1", runId: "r1" };
const human = { kind: "user" as const };

function setup() {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  const knowledge = new KnowledgeStore(projects.db);
  const project = projects.createProject({ name: "P", instructions: "", allowAgentMemory: true });
  return { projects, tasks, knowledge, project, close: () => projects.close() };
}

test("backlog items are added, listed, updated and converted into tasks", () => {
  const h = setup();
  try {
    const item = h.knowledge.addBacklogItem(h.project.id, { title: "Add caching", note: "redis", priority: "P2" }, ai);
    assert.equal(item.status, "open"); assert.equal(item.authorKind, "session");
    assert.equal(h.knowledge.listBacklog(h.project.id).length, 1);
    const edited = h.knowledge.updateBacklogItem(h.project.id, item.id, { title: "Add caching layer", note: "redis", priority: "P1", expectedRevision: item.revision });
    assert.equal(edited.priority, "P1");
    assert.throws(() => h.knowledge.updateBacklogItem(h.project.id, item.id, { title: "x", note: "", priority: "P1", expectedRevision: 1 }), status(409));
    const { backlog, taskId } = h.knowledge.convertBacklogItem(h.project.id, item.id, seed => h.tasks.createTask(h.project.id, { title: seed.title, description: seed.description, priority: seed.priority }));
    assert.equal(backlog.status, "converted"); assert.equal(backlog.convertedTaskId, taskId);
    assert.equal(h.tasks.getTask(h.project.id, taskId).title, "Add caching layer");
    assert.throws(() => h.knowledge.convertBacklogItem(h.project.id, item.id, () => ({ id: "x" })), status(409));
    assert.equal(h.knowledge.listBacklog(h.project.id, { status: "open" }).length, 0);
  } finally { h.close(); }
});

test("technical logs are append-only and searchable by text and category", () => {
  const h = setup();
  try {
    h.knowledge.addTechnicalLog(h.project.id, { resource: "api-gateway", category: "networking", reason: "open port 443", newState: "443 open", verification: "curl ok" }, ai);
    h.knowledge.addTechnicalLog(h.project.id, { resource: "users table", category: "database", reason: "add index", newState: "idx_users_email" }, human);
    assert.equal(h.knowledge.searchTechnicalLogs(h.project.id).length, 2);
    assert.equal(h.knowledge.searchTechnicalLogs(h.project.id, { category: "database" }).length, 1);
    const found = h.knowledge.searchTechnicalLogs(h.project.id, { query: "port 443" });
    assert.equal(found.length, 1); assert.equal(found[0].resource, "api-gateway"); assert.equal(found[0].authorKind, "session");
  } finally { h.close(); }
});

test("architecture decisions are numbered, revisioned and searchable", () => {
  const h = setup();
  try {
    const d1 = h.knowledge.addDecision(h.project.id, { title: "Use SQLite", decision: "Single projects.sqlite", reason: "FK integrity" }, ai);
    const d2 = h.knowledge.addDecision(h.project.id, { title: "Run-scoped MCP", decision: "Bearer per run" }, human);
    assert.equal(d1.seq, 1); assert.equal(d2.seq, 2);
    const updated = h.knowledge.updateDecision(h.project.id, d1.id, { title: "Use SQLite (WAL)", context: "", decision: "Single projects.sqlite with WAL", reason: "FK + concurrency", alternatives: "Postgres", consequences: "local only", relatedTaskIds: [], status: "accepted", expectedRevision: 1 });
    assert.equal(updated.revision, 2);
    assert.throws(() => h.knowledge.updateDecision(h.project.id, d1.id, { title: "x", context: "", decision: "y", reason: "", alternatives: "", consequences: "", relatedTaskIds: [], status: "accepted", expectedRevision: 1 }), status(409));
    assert.equal(h.knowledge.searchDecisions(h.project.id, { query: "WAL" }).length, 1);
    const revs = h.projects.db.prepare("SELECT COUNT(*) c FROM decision_revisions WHERE decision_id = ?").get(d1.id) as { c: number };
    assert.equal(revs.c, 2, "each version recorded");
  } finally { h.close(); }
});

test("deployments record append-only history", () => {
  const h = setup();
  try {
    h.knowledge.recordDeployment(h.project.id, { environment: "staging", commitHash: "abc123", version: "1.0.0", status: "succeeded", result: "ok", healthChecks: "200" }, ai);
    h.knowledge.recordDeployment(h.project.id, { environment: "production", commitHash: "def456", status: "failed", result: "healthcheck failed" }, human);
    assert.equal(h.knowledge.deploymentHistory(h.project.id).length, 2);
    assert.equal(h.knowledge.deploymentHistory(h.project.id, { environment: "production" })[0].status, "failed");
  } finally { h.close(); }
});

test("approvals are requested by AI and decided only by a human", () => {
  const h = setup();
  try {
    const task = h.tasks.createTask(h.project.id, { title: "Deploy" }, human);
    const approval = h.knowledge.requestApproval(h.project.id, { taskId: task.id, kind: "deployment", summary: "Deploy 1.0 to prod", proposedAction: "helm upgrade" }, ai);
    assert.equal(approval.status, "requested"); assert.equal(approval.requestedByKind, "session");
    assert.throws(() => h.knowledge.decideApproval(h.project.id, approval.id, { decision: "approved" }, ai), status(403));
    const decided = h.knowledge.decideApproval(h.project.id, approval.id, { decision: "approved", note: "ship it" }, human);
    assert.equal(decided.status, "approved"); assert.ok(decided.decidedAt);
    assert.throws(() => h.knowledge.decideApproval(h.project.id, approval.id, { decision: "rejected" }, human), status(409));
    assert.equal(h.knowledge.listApprovals(h.project.id, { status: "approved" }).length, 1);
  } finally { h.close(); }
});
