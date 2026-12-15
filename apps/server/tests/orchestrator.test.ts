import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { OrchestratorStore } from "../src/orchestrator-store.js";
import { TaskOrchestrator, type OrchestratorRunner } from "../src/orchestrator.js";

class FakeRunner implements OrchestratorRunner {
  capacity = true;
  started: Array<{ runId: string; taskId: string; attempt: number }> = [];
  stopped: string[] = [];
  private n = 0;
  hasCapacity(): boolean { return this.capacity; }
  startRun(input: { execution: { id: string; attempt: number }; task: { id: string } }) {
    const runId = `run-${++this.n}`;
    this.started.push({ runId, taskId: input.task.id, attempt: input.execution.attempt });
    return { runId, sessionId: `sess-${this.n}` };
  }
  stopRun(runId: string): void { this.stopped.push(runId); }
  lastRunId(): string { return this.started.at(-1)!.runId; }
}

function setup(config: Record<string, unknown> = {}) {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  let now = Date.UTC(2023, 0, 1, 23, 0, 0); // Sunday 23:00 UTC
  const store = new OrchestratorStore(projects.db, () => now);
  const runner = new FakeRunner();
  const orch = new TaskOrchestrator({ projects, tasks, store, runner, deviceId: "dev-A", defaultEnvironment: "cloud", now: () => now });
  orch.setConfig({ enabled: true, reservedManualSlots: 0, maxConcurrentTasks: 3, maxConcurrentPerProject: 5, workers: { claude: 5, codex: 5, cursor: 5 }, ...config });
  const project = projects.createProject({ name: "P", instructions: "", allowAgentMemory: true });
  const ready = (title: string, extra: Record<string, unknown> = {}) => {
    const t = tasks.createTask(project.id, { title, assignedRunner: "claude", ...extra });
    tasks.updateStatus(project.id, t.id, { status: "READY" }, { kind: "user" });
    return tasks.getTask(project.id, t.id);
  };
  return { projects, tasks, store, runner, orch, project, ready, setNow: (n: number) => { now = n; }, getNow: () => now, close: () => projects.close() };
}

test("eligibility honours dependencies, schedule time and priority ordering", () => {
  const h = setup();
  try {
    const a = h.ready("A", { priority: "P2" });
    const b = h.tasks.createTask(h.project.id, { title: "B", dependencies: [a.id], priority: "P0" });
    h.tasks.updateStatus(h.project.id, b.id, { status: "READY" }, { kind: "user" });
    const future = h.ready("later", { priority: "P0", scheduledStartAt: h.getNow() + 1_000_000 });
    const ids = h.orch.eligibleTasks().map(t => t.id);
    assert.ok(ids.includes(a.id), "A is eligible");
    assert.ok(!ids.includes(b.id), "B blocked by incomplete dependency A");
    assert.ok(!ids.includes(future.id), "scheduled-for-later task not yet eligible");
    // Complete A -> B becomes eligible and, being P0, sorts ahead of everything.
    h.tasks.updateStatus(h.project.id, a.id, { status: "QUEUED" }, { kind: "user" });
    h.tasks.updateStatus(h.project.id, a.id, { status: "IN_PROGRESS" }, { kind: "user" });
    h.tasks.updateStatus(h.project.id, a.id, { status: "COMPLETED" }, { kind: "user" });
    assert.equal(h.orch.eligibleTasks()[0].id, b.id, "P0 sorts first");
  } finally { h.close(); }
});

test("tick respects global concurrency and the atomic lease (no double execution)", () => {
  const h = setup({ maxConcurrentTasks: 2 });
  try {
    for (let i = 0; i < 4; i++) h.ready(`T${i}`);
    assert.equal(h.orch.tick(), 2, "only 2 start (global cap)");
    assert.equal(h.runner.started.length, 2);
    assert.equal(h.store.activeExecutions().length, 2);
    assert.equal(h.orch.tick(), 0, "no more capacity");
    // The two running tasks each have exactly one active execution; re-claim is refused.
    const running = h.store.activeExecutions()[0];
    assert.equal(h.store.hasActiveExecution(running.taskId), true);
    assert.equal(h.store.claim({ taskId: running.taskId, projectId: h.project.id, attempt: 2, runner: "claude", model: "", reasoningEffort: "", environment: "cloud", snapshotId: null, branch: null, worktreePath: null, leaseOwner: "dev-A", leaseMs: 1000 }), null);
  } finally { h.close(); }
});

test("per-project and worker-pool caps limit concurrent starts", () => {
  const h = setup({ maxConcurrentTasks: 10, maxConcurrentPerProject: 1, workers: { claude: 5, codex: 0, cursor: 0 } });
  try {
    for (let i = 0; i < 3; i++) h.ready(`T${i}`);
    assert.equal(h.orch.tick(), 1, "per-project cap of 1");
  } finally { h.close(); }
});

test("a completed run does not auto-complete the task; failures retry up to maxAttempts", () => {
  const h = setup({ maxConcurrentTasks: 1 });
  try {
    const t = h.ready("Retry me"); // default maxAttempts = 3
    assert.equal(h.orch.tick(), 1);
    const run1 = h.runner.lastRunId();
    h.orch.onRunOutcome(run1, "completed");
    assert.equal(h.store.getExecutionByRunId(run1)!.status, "succeeded");
    assert.equal(h.tasks.getTask(h.project.id, t.id).status, "NEEDS_HUMAN_REVIEW", "an idle unfinished task needs attention, not automatic completion");
    // Now exercise retry on a fresh task.
    const r = h.ready("Flaky");
    h.orch.tick();
    h.orch.onRunOutcome(h.runner.lastRunId(), "failed", "boom"); // auto-retries inside onRunOutcome
    h.orch.onRunOutcome(h.runner.lastRunId(), "failed", "boom");
    h.orch.onRunOutcome(h.runner.lastRunId(), "failed", "boom"); // 3rd attempt, no more retries
    const execs = h.store.listExecutions({ taskId: r.id });
    assert.equal(execs.length, 3, "exactly maxAttempts executions");
    assert.equal(h.tasks.getTask(h.project.id, r.id).status, "FAILED");
  } finally { h.close(); }
});

test("pause, emergency stop and manual run behave correctly", () => {
  const h = setup({ maxConcurrentTasks: 5 });
  try {
    const t = h.ready("A");
    h.orch.pause();
    assert.equal(h.orch.tick(), 0, "paused: nothing starts");
    const exec = h.orch.runTaskNow(h.project.id, t.id); // manual bypasses pause
    assert.equal(exec.status, "running");
    assert.throws(() => h.orch.runTaskNow(h.project.id, t.id), /active execution/);
    h.orch.emergencyStop();
    assert.ok(h.runner.stopped.includes(exec.runId!), "running run is stopped");
    assert.equal(h.store.getExecution(exec.id).status, "stopped");
    assert.equal(h.tasks.getTask(h.project.id, t.id).status, "FAILED");
  } finally { h.close(); }
});

test("restart checks the active lease before resetting anything and never stops another worker", () => {
  const h = setup();
  try {
    const first = h.ready("First"), other = h.ready("Other");
    h.orch.tick();
    const before = h.tasks.getTask(h.project.id, first.id);
    assert.throws(() => h.orch.runTaskNow(h.project.id, first.id, { restart: true }), /active execution/);
    assert.deepEqual(h.tasks.getTask(h.project.id, first.id), before);
    assert.equal(h.store.activeExecutions().length, 2); assert.deepEqual(h.runner.stopped, []);
    assert.ok(h.store.activeExecutions().some(execution => execution.taskId === other.id));
  } finally { h.close(); }
});

test("Start accepts a new task and Continue preserves approval and requested changes", () => {
  const h = setup({ enabled: false });
  try {
    const task = h.tasks.createTask(h.project.id, { title: "New task", requiresHumanReview: true, requiresDeployment: true });
    const first = h.orch.runTaskNow(h.project.id, task.id);
    const review = h.tasks.requestReview(h.project.id, task.id, { kind: "implementation", note: "Ready for review" });
    h.orch.onRunOutcome(first.runId!, "completed");
    h.tasks.recordReviewDecision(h.project.id, task.id, { decision: "APPROVED", finish: true, expectedRevision: review.revision });
    const continued = h.orch.runTaskNow(h.project.id, task.id);
    assert.equal(h.tasks.getTask(h.project.id, task.id).reviewStatus, "APPROVED");
    assert.equal(continued.attempt, 2);
  } finally { h.close(); }
});

test("returning a running task to READY preserves all live executions and waits before rerunning", () => {
  const h = setup();
  try {
    const task = h.ready("Run again", { maxAttempts: 1 });
    const other = h.ready("Unrelated work");
    assert.equal(h.orch.tick(), 2);
    const original = h.store.activeExecutions().find(e => e.taskId === task.id)!;
    const unrelated = h.store.activeExecutions().find(e => e.taskId === other.id)!;
    h.tasks.updateStatus(h.project.id, task.id, { status: "READY" }, { kind: "user" });
    assert.equal(h.orch.tick(), 0, "active lease prevents a parallel duplicate");
    assert.throws(() => h.orch.runTaskNow(h.project.id, task.id), /active execution/);
    assert.equal(h.store.getExecution(original.id).status, "running");
    assert.equal(h.store.getExecution(unrelated.id).status, "running");
    assert.deepEqual(h.runner.stopped, []);
    h.tasks.reportProgress(h.project.id, task.id, { progress: 75 }, { kind: "session", runId: original.runId! });
    h.orch.pause();
    h.orch.onRunOutcome(original.runId!, "failed", "old run failed after manual reset");
    assert.equal(h.tasks.getTask(h.project.id, task.id).status, "READY", "old outcome does not overwrite explicit rerun request");
    h.orch.resume();
    assert.equal(h.runner.started.filter(r => r.taskId === task.id).length, 2, "one fresh execution starts");
    assert.equal(h.tasks.getTask(h.project.id, task.id).progress, 0, "old progress is cleared again when the fresh run starts");
    assert.equal(h.store.getExecution(unrelated.id).status, "running");
    assert.deepEqual(h.runner.stopped, []);
  } finally { h.close(); }
});

test("schedule window gates autonomous starts; recover requeues orphaned executions", () => {
  const h = setup({ schedule: { enabled: true, timezone: "UTC", start: "22:00", end: "06:00", days: [0, 1, 2, 3, 4, 5, 6] } });
  try {
    h.ready("night work");
    assert.equal(h.orch.withinWindow(h.orch.getConfig()), true, "23:00 is inside 22:00-06:00");
    assert.equal(h.orch.tick() >= 1, true);
    h.setNow(Date.UTC(2023, 0, 2, 12, 0, 0)); // next day noon: outside window
    assert.equal(h.orch.withinWindow(h.orch.getConfig()), false);
    h.ready("day work");
    assert.equal(h.orch.tick(), 0, "outside window: no new autonomous starts");
    // Expire the running lease and recover.
    h.setNow(h.getNow() + 10 * 60 * 60 * 1000);
    const before = h.store.activeExecutions().length;
    assert.equal(before, 1);
    h.orch.recover();
    assert.equal(h.store.activeExecutions().length, 0, "orphaned execution released");
  } finally { h.close(); }
});
