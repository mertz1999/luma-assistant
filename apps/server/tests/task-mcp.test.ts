import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ProjectStore } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { KnowledgeStore } from "../src/knowledge-store.js";
import { TaskRuntime } from "../src/task-runtime.js";

async function harness() {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  const knowledge = new KnowledgeStore(projects.db);
  const runtime = new TaskRuntime(projects, tasks, knowledge);
  const project = projects.createProject({ name: "P", instructions: "Use workspaces.", architecture: "monorepo", allowAgentMemory: true });
  const other = projects.createProject({ name: "Other", instructions: "", allowAgentMemory: true });
  const session = projects.ensureSession("sess", project.id);
  const task = tasks.createTask(project.id, { title: "Build it", spec: "do work", requiresHumanReview: false }, { kind: "user" });
  const foreignTask = tasks.createTask(other.id, { title: "secret" }, { kind: "user" });
  const app = express(); app.use(express.json());
  app.all("/api/mcp/tasks", (req, res) => { void runtime.handle(req, res); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/mcp/tasks`;
  runtime.url = url;
  const connect = async (token: string) => {
    const client = new Client({ name: "luma-tasks-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  };
  return { projects, tasks, knowledge, runtime, project, other, session, task, foreignTask, connect,
    close: async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); projects.close(); } };
}

test("luma-tasks MCP exposes tools, scopes to the assigned task, and records session provenance", async () => {
  const h = await harness();
  const token = h.runtime.issue({ runId: "run-1", sessionId: h.session.id, projectId: h.project.id, writable: true, taskId: h.task.id });
  const client = await h.connect(token);
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(names.includes("task_get_current") && names.includes("task_update_status") && names.includes("project_get_context"));
    const current = await client.callTool({ name: "task_get_current", arguments: {} });
    assert.equal((current.structuredContent as any).task.id, h.task.id);
    const started = await client.callTool({ name: "task_update_status", arguments: { status: "READY" } });
    // READY is illegal straight from BACKLOG? BACKLOG->READY is allowed; then QUEUED, IN_PROGRESS.
    assert.equal(started.isError, undefined);
    await client.callTool({ name: "task_update_status", arguments: { status: "QUEUED" } });
    await client.callTool({ name: "task_update_status", arguments: { status: "IN_PROGRESS", note: "go" } });
    const progressed = await client.callTool({ name: "task_update_progress", arguments: { progress: 50 } });
    assert.equal((progressed.structuredContent as any).task.progress, 50);
    // Provenance: the history event is attributed to the session, not a user.
    const hist = h.tasks.statusHistory(h.project.id, h.task.id);
    assert.deepEqual(hist[0].actor, { kind: "session", runId: "run-1", sessionId: h.session.id });
  } finally { await client.close(); await h.close(); }
});

test("the MCP rejects model-supplied scope, cross-task action, and foreign projects", async () => {
  const h = await harness();
  const token = h.runtime.issue({ runId: "run-2", sessionId: h.session.id, projectId: h.project.id, writable: true, taskId: h.task.id });
  const client = await h.connect(token);
  try {
    // Supplying projectId is forbidden — scope is server-owned.
    const scoped = await client.callTool({ name: "task_create", arguments: { title: "x", projectId: h.other.id } });
    assert.equal(scoped.isError, true);
    // Cannot act on a different task than the assignment.
    const cross = await client.callTool({ name: "task_update_status", arguments: { taskId: h.foreignTask.id, status: "READY" } });
    assert.equal(cross.isError, true);
    // Even naming another task in the SAME project is refused while assigned.
    const sibling = h.tasks.createTask(h.project.id, { title: "sibling" }, { kind: "user" });
    const crossSame = await client.callTool({ name: "task_get", arguments: { taskId: sibling.id } });
    assert.equal((crossSame.structuredContent as any).task.id, sibling.id, "reads across the project are allowed");
    const mutateOther = await client.callTool({ name: "task_update_status", arguments: { taskId: sibling.id, status: "READY" } });
    assert.equal(mutateOther.isError, true, "but mutating a non-assigned task is refused");
  } finally { await client.close(); await h.close(); }
});

test("knowledge tools (backlog, technical log, approval) work over MCP and attribute the session", async () => {
  const h = await harness();
  const token = h.runtime.issue({ runId: "run-k", sessionId: h.session.id, projectId: h.project.id, writable: true, taskId: h.task.id });
  const client = await h.connect(token);
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(["backlog_add", "technical_log_add", "decision_add", "deployment_record", "request_approval", "execution_get_current"].every(n => names.includes(n)));
    const backlog = await client.callTool({ name: "backlog_add", arguments: { title: "Follow-up: add tests", priority: "P3" } });
    assert.equal((backlog.structuredContent as any).item.authorKind, "session");
    await client.callTool({ name: "technical_log_add", arguments: { resource: "db", category: "database", reason: "add index", newState: "idx" } });
    assert.equal(h.knowledge.searchTechnicalLogs(h.project.id)[0].taskId, h.task.id, "log auto-scoped to the assigned task");
    const approval = await client.callTool({ name: "request_approval", arguments: { kind: "deployment", summary: "ship" } });
    const appId = (approval.structuredContent as any).approval.id;
    assert.equal(h.knowledge.getApproval(h.project.id, appId).requestedByKind, "session");
    assert.equal(h.knowledge.getApproval(h.project.id, appId).taskId, h.task.id, "approval scoped to assignment");
  } finally { await client.close(); await h.close(); }
});

test("read-only grants expose only read tools and an invalid/revoked token is rejected", async () => {
  const h = await harness();
  const readToken = h.runtime.issue({ runId: "run-3", sessionId: h.session.id, projectId: h.project.id, writable: false, taskId: h.task.id });
  const client = await h.connect(readToken);
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.ok(names.includes("task_get_current"));
    assert.ok(!names.includes("task_update_status"), "write tools hidden in read-only mode");
    assert.ok(!names.includes("task_create"));
  } finally { await client.close(); }
  await assert.rejects(() => h.connect("not-a-real-token"));
  const revokedToken = h.runtime.issue({ runId: "run-4", sessionId: h.session.id, projectId: h.project.id, writable: true });
  h.runtime.revokeRun("run-4");
  await assert.rejects(() => h.connect(revokedToken));
  await h.close();
});
