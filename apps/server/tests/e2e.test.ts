import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { KnowledgeStore } from "../src/knowledge-store.js";
import { OrchestratorStore } from "../src/orchestrator-store.js";
import { NotificationStore, Notifier } from "../src/notification-store.js";
import { TaskRuntime } from "../src/task-runtime.js";
import { TaskOrchestrator, type OrchestratorRunner } from "../src/orchestrator.js";

// End-to-end with a simulated runner that drives the REAL luma-tasks MCP as the AI would:
// define a task -> orchestrator claims + starts -> AI reports progress/logs + requests review
// via MCP -> human approves -> AI completes -> orchestrator records the outcome -> a completion
// notification is raised. No real CLI is spawned; everything else is the production code path.
test("define -> orchestrate -> AI reports via MCP -> human review -> complete -> notify", () => {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  const knowledge = new KnowledgeStore(projects.db);
  const orchStore = new OrchestratorStore(projects.db);
  const notifications = new NotificationStore(projects.db);
  const runtime = new TaskRuntime(projects, tasks, knowledge);
  runtime.executions = orchStore;
  const notifier = new Notifier(notifications, knowledge);
  tasks.onLifecycle = (t, k, f) => notifier.fromTaskLifecycle(t, k, f);
  knowledge.onChange = c => notifier.fromKnowledge(c.projectId, c.section, c.id);

  const project = projects.createProject({ name: "Platform", instructions: "ship it", allowAgentMemory: true });
  const task = tasks.createTask(project.id, { title: "Add rate limiting", spec: "limit to 100rps", requiresHumanReview: true }, { kind: "user" });
  tasks.updateStatus(project.id, task.id, { status: "READY" }, { kind: "user" });

  let aiToken = "", aiRunId = "";
  const runner: OrchestratorRunner = {
    hasCapacity: () => true,
    startRun: ({ execution, task: t }) => {
      const runId = `run-${execution.id.slice(0, 6)}`;
      const binding = projects.ensureSession(runId, t.projectId);
      aiToken = runtime.issue({ runId, sessionId: binding.id, projectId: t.projectId, writable: true, taskId: t.id, executionId: execution.id });
      aiRunId = runId;
      // The AI, over MCP, reads its assignment and reports work honestly.
      assert.equal((runtime.invoke(aiToken, "task_get_current", {}) as any).task.id, t.id);
      runtime.invoke(aiToken, "task_update_progress", { progress: 60, note: "wired middleware" });
      runtime.invoke(aiToken, "technical_log_add", { resource: "api", category: "api", reason: "add limiter", newState: "100rps", verification: "load test ok" });
      runtime.invoke(aiToken, "request_approval", { kind: "implementation", summary: "ready for review" });
      runtime.invoke(aiToken, "task_request_review", { kind: "implementation", note: "please review" });
      return { runId, sessionId: binding.id };
    },
  };
  const orch = new TaskOrchestrator({ projects, tasks, store: orchStore, runner, deviceId: "dev", defaultEnvironment: "cloud" });
  // 1. Enabling runs a scheduling pass that claims and starts the eligible task immediately.
  orch.setConfig({ enabled: true, reservedManualSlots: 0, maxConcurrentTasks: 2 });
  const exec = orchStore.activeExecutions()[0];
  assert.ok(exec && exec.status === "running", "task claimed and started");
  assert.equal(tasks.getTask(project.id, task.id).status, "NEEDS_HUMAN_REVIEW", "AI requested review, not self-completed");
  assert.equal(tasks.getTask(project.id, task.id).progress, 60);
  assert.equal(knowledge.searchTechnicalLogs(project.id).length, 1, "AI recorded a technical log via MCP");
  assert.equal(knowledge.listApprovals(project.id, "requested").length, 1);

  // 2. AI may NOT complete a review-gated task before a human approves.
  assert.throws(() => runtime.invoke(aiToken, "task_update_status", { status: "COMPLETED" }));

  // 3. A human approves (task review axis), then the AI completes.
  tasks.recordReviewDecision(project.id, task.id, { decision: "APPROVED", note: "LGTM" }, { kind: "user" });
  runtime.invoke(aiToken, "task_update_status", { status: "COMPLETED", note: "done" });
  assert.equal(tasks.getTask(project.id, task.id).status, "COMPLETED");

  // 4. The run finishes; orchestrator records the execution outcome (not task completion).
  orch.onRunOutcome(aiRunId, "completed");
  assert.equal(orchStore.getExecutionByRunId(aiRunId)!.status, "succeeded");
  assert.equal(orchStore.activeExecutions().length, 0);

  // 5. A completion notification was raised.
  assert.ok(notifications.list().some(n => n.kind === "task_completed"));

  // 6. The AI can read its own execution history via MCP.
  const history = runtime.invoke(aiToken, "execution_get_history", {}) as { executions: unknown[] };
  assert.equal(history.executions.length, 1);

  projects.close();
});
