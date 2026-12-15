import test from "node:test";
import assert from "node:assert/strict";
import { ProjectStore } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { TaskRuntime } from "../src/task-runtime.js";
import { KnowledgeStore } from "../src/knowledge-store.js";
import { OrchestratorStore } from "../src/orchestrator-store.js";
import { buildTaskPrompt } from "../src/task-prompt.js";

test("the first message sends extra instructions, the frozen specification, acceptance criteria and lifecycle guidance in order", () => {
  const projects = new ProjectStore(":memory:"), tasks = new TaskStore(projects.db);
  try {
    const project = projects.createProject({ name: "Prompt fixture" });
    const task = tasks.createTask(project.id, { title: "Build the four-stage board", systemPrompt: "Keep active chats running.", spec: "Show exactly four stages.", acceptanceCriteria: "Keep keyboard access and session popups.", requiresHumanReview: true, requiresDeployment: true });
    const snapshot = tasks.snapshotSpecification(project.id, task.id);
    const prompt = buildTaskPrompt({ ...task, spec: "Later edited specification" }, snapshot, "Make the cards readable on phones.");
    assert.throws(() => buildTaskPrompt(task, { ...snapshot, taskId: "another-task" }), /does not belong/);
    const order = ["Keep active chats running.", "Show exactly four stages.", "Keep keyboard access and session popups.", "Make the cards readable on phones.", "## Workflow and status updates"].map(text => prompt.indexOf(text));
    assert.ok(order.every((position, index) => position >= 0 && (!index || position > order[index - 1])));
    assert.ok(!prompt.includes("Later edited specification"));
    for (const text of ["To do, Working, Needs you and Done", "task_request_review", "task_report_blocker", "task_submit_result", "COMPLETED", "DEPLOYED", "Human review required for this task: yes", "Deployment required: yes", "Before ending the run", "never start a duplicate execution"]) assert.ok(prompt.includes(text), text);
  } finally { projects.close(); }
});

test("task_get_spec stays bound to this execution snapshot even if a newer snapshot exists", () => {
  const projects = new ProjectStore(":memory:"), tasks = new TaskStore(projects.db), runtime = new TaskRuntime(projects, tasks, new KnowledgeStore(projects.db)), executions = new OrchestratorStore(projects.db);
  runtime.executions = executions;
  try {
    const project = projects.createProject({ name: "Frozen fixture" });
    const task = tasks.createTask(project.id, { title: "Original title", spec: "Original spec", acceptanceCriteria: "Original criteria" });
    const snapshot = tasks.snapshotSpecification(project.id, task.id);
    const execution = executions.claim({ taskId: task.id, projectId: project.id, attempt: 1, runner: "codex", model: "", reasoningEffort: "", environment: "cloud", snapshotId: snapshot.id, branch: null, worktreePath: null, leaseOwner: "fixture", leaseMs: 60000 })!;
    const session = projects.ensureSession("fixture-session", project.id);
    const token = runtime.issue({ projectId: project.id, sessionId: session.id, runId: "fixture-run", taskId: task.id, executionId: execution.id, writable: true });
    const current = tasks.getTask(project.id, task.id);
    tasks.updateTask(project.id, task.id, { ...current, title: "New title", spec: "New spec", acceptanceCriteria: "New criteria", expectedRevision: current.revision });
    tasks.snapshotSpecification(project.id, task.id);
    const value = runtime.invoke(token, "task_get_spec", {}) as any;
    assert.equal(value.snapshot.id, snapshot.id); assert.equal(value.title, "Original title"); assert.equal(value.spec, "Original spec"); assert.equal(value.acceptanceCriteria, "Original criteria");
    const chatToken = runtime.issue({ projectId: project.id, sessionId: session.id, runId: "ordinary-chat", writable: true });
    assert.equal((runtime.invoke(chatToken, "task_get_spec", { taskId: task.id }) as any).spec, "New spec", "ordinary chats read the current editor specification");
  } finally { projects.close(); }
});
