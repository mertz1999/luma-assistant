import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore, ProjectError } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";
import { taskStatusSchema } from "@luma/shared";

const status = (code: number) => (error: unknown) => error instanceof ProjectError && error.status === code;
const ai = { kind: "session" as const, sessionId: "sess-1", runId: "run-1" };
const human = { kind: "user" as const };

function setup() {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  const project = projects.createProject({ name: "P", instructions: "", allowAgentMemory: true });
  return { projects, tasks, project, close: () => projects.close() };
}

test("approving a result can finish it atomically, rejects stale reviews and preserves deployment requirements", () => {
  const h = setup();
  try {
    for (const requiresDeployment of [false, true]) {
      const task = h.tasks.createTask(h.project.id, { title: "Review result", requiresHumanReview: true, requiresDeployment });
      h.tasks.updateStatus(h.project.id, task.id, { status: "READY" }, human);
      h.tasks.updateStatus(h.project.id, task.id, { status: "QUEUED" }, human);
      h.tasks.updateStatus(h.project.id, task.id, { status: "IN_PROGRESS" }, ai);
      const pending = h.tasks.requestReview(h.project.id, task.id, { kind: "implementation", note: "Tests passed; review this result." }, ai);
      assert.throws(() => h.tasks.recordReviewDecision(h.project.id, task.id, { decision: "APPROVED", finish: true, expectedRevision: pending.revision - 1 }, human), status(409));
      assert.equal(h.tasks.getTask(h.project.id, task.id).reviewStatus, "REQUESTED");
      assert.throws(() => h.tasks.recordReviewDecision(h.project.id, task.id, { decision: "APPROVED", finish: true }, ai), status(403));
      const reviewed = h.tasks.recordReviewDecision(h.project.id, task.id, { decision: "APPROVED", finish: true, expectedRevision: pending.revision }, human);
      assert.equal(reviewed.reviewStatus, "APPROVED");
      assert.equal(reviewed.status, requiresDeployment ? "NEEDS_HUMAN_REVIEW" : "COMPLETED");
      if (requiresDeployment) {
        assert.throws(() => h.tasks.updateStatus(h.project.id, task.id, { status: "COMPLETED" }, ai), status(409));
        h.tasks.updateStatus(h.project.id, task.id, { status: "IN_PROGRESS" }, ai);
        h.tasks.updateStatus(h.project.id, task.id, { status: "DEPLOYING" }, ai);
        assert.equal(h.tasks.updateStatus(h.project.id, task.id, { status: "DEPLOYED", note: "Verified deployed revision and health." }, ai).status, "DEPLOYED");
      }
      const current = h.tasks.getTask(h.project.id, task.id);
      const edited = h.tasks.updateTask(h.project.id, task.id, { ...current, spec: "A different approved scope is required", expectedRevision: current.revision });
      assert.equal(edited.reviewStatus, "NONE", "an approval cannot be reused for changed instructions");
    }
  } finally { h.close(); }
});

test("valid transitions are recorded with provenance; invalid transitions are rejected", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "T" });
    assert.throws(() => tasks.updateStatus(project.id, task.id, { status: "DEPLOYED" }, ai), status(409)); // BACKLOG->DEPLOYED illegal
    tasks.updateStatus(project.id, task.id, { status: "READY" }, human);
    tasks.updateStatus(project.id, task.id, { status: "QUEUED" }, human);
    const running = tasks.updateStatus(project.id, task.id, { status: "IN_PROGRESS", note: "starting" }, ai);
    assert.equal(running.status, "IN_PROGRESS");
    const history = tasks.statusHistory(project.id, task.id);
    assert.equal(history[0].toStatus, "IN_PROGRESS"); assert.equal(history[0].kind, "status");
    assert.deepEqual(history[0].actor, ai);
    assert.equal(history.at(-1)!.kind, "create", "creation is the first recorded event");
  } finally { close(); }
});

test("a human can return every task status to READY without losing history or deployment facts", () => {
  const { projects, tasks, project, close } = setup();
  try {
    for (const from of taskStatusSchema.options) {
      const task = tasks.createTask(project.id, { title: `Reopen ${from}`, spec: "Keep this specification", requiresHumanReview: true });
      projects.db.prepare("UPDATE tasks SET status = ?, progress = 80, blocker = 'Old blocker', review_status = 'APPROVED', deployment_status = 'DEPLOYED', cancelled_at = 1, archived_at = 1 WHERE id = ?").run(from, task.id);
      const ready = tasks.updateStatus(project.id, task.id, { status: "READY", note: "Run again" }, human);
      assert.equal(ready.status, "READY", from);
      assert.equal(ready.progress, 0);
      assert.equal(ready.blocker, null);
      assert.equal(ready.reviewStatus, "NONE", "new work requires fresh approval");
      assert.equal(ready.cancelledAt, null);
      assert.equal(ready.archivedAt, null);
      assert.equal(ready.deploymentStatus, "DEPLOYED", "deployment facts remain independent");
      assert.equal(ready.spec, task.spec);
      assert.equal(ready.specRevision, task.specRevision);
      assert.ok(tasks.statusHistory(project.id, task.id).some(e => e.fromStatus === from && e.toStatus === "READY" && e.note === "Run again" && e.actor.kind === "user"));
    }
  } finally { close(); }
});

test("READY override does not give AI sessions permission to reopen active, terminal or archived tasks", () => {
  const { projects, tasks, project, close } = setup();
  try {
    for (const from of ["IN_PROGRESS", "TESTING", "COMPLETED", "DEPLOYED", "CANCELLED"]) {
      const task = tasks.createTask(project.id, { title: from });
      projects.db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(from, task.id);
      assert.throws(() => tasks.updateStatus(project.id, task.id, { status: "READY" }, ai), status(409));
      assert.equal(tasks.getTask(project.id, task.id).status, from);
    }
    const archived = tasks.createTask(project.id, { title: "Archived" });
    tasks.archiveTask(project.id, archived.id, { expectedRevision: archived.revision });
    assert.throws(() => tasks.updateStatus(project.id, archived.id, { status: "READY" }, ai), status(409));
  } finally { close(); }
});

test("progress, blocker and tests reporting attach evidence without faking completion", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "T" });
    tasks.updateStatus(project.id, task.id, { status: "READY" }, human);
    tasks.updateStatus(project.id, task.id, { status: "QUEUED" }, human);
    tasks.updateStatus(project.id, task.id, { status: "IN_PROGRESS" }, ai);
    assert.equal(tasks.reportProgress(project.id, task.id, { progress: 40, note: "half" }, ai).progress, 40);
    const blocked = tasks.reportBlocker(project.id, task.id, { blocker: "missing API key" }, ai);
    assert.equal(blocked.status, "BLOCKED"); assert.equal(blocked.blocker, "missing API key");
    tasks.updateStatus(project.id, task.id, { status: "IN_PROGRESS" }, ai); // unblock clears blocker
    assert.equal(tasks.getTask(project.id, task.id).blocker, null);
    const tested = tasks.reportTests(project.id, task.id, { passed: false, summary: "2 failing", evidence: "npm test: 2 failed" }, ai);
    assert.equal(tested.status, "IN_PROGRESS", "reporting failing tests does not complete the task");
    assert.ok(tasks.statusHistory(project.id, task.id).some(e => e.kind === "tests" && e.note.includes("FAILED")));
  } finally { close(); }
});

test("AI cannot cancel, self-approve, or self-complete a task that requires human review", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "T", requiresHumanReview: true });
    tasks.updateStatus(project.id, task.id, { status: "READY" }, human);
    tasks.updateStatus(project.id, task.id, { status: "QUEUED" }, human);
    assert.throws(() => tasks.updateStatus(project.id, task.id, { status: "CANCELLED" }, ai), status(403)); // legal transition, forbidden for AI
    tasks.updateStatus(project.id, task.id, { status: "IN_PROGRESS" }, ai);
    assert.throws(() => tasks.updateStatus(project.id, task.id, { status: "COMPLETED" }, ai), status(403));
    assert.throws(() => tasks.recordReviewDecision(project.id, task.id, { decision: "APPROVED" }, ai), status(403));
    // AI requests review; a human approves; then completion is permitted.
    const requested = tasks.requestReview(project.id, task.id, { kind: "implementation", note: "ready" }, ai);
    assert.equal(requested.status, "NEEDS_HUMAN_REVIEW"); assert.equal(requested.reviewStatus, "REQUESTED");
    const approved = tasks.recordReviewDecision(project.id, task.id, { decision: "APPROVED", note: "LGTM" }, human);
    assert.equal(approved.reviewStatus, "APPROVED");
    const completed = tasks.updateStatus(project.id, task.id, { status: "COMPLETED" }, ai);
    assert.equal(completed.status, "COMPLETED");
  } finally { close(); }
});

test("review changes send the task back; execution, review and deployment statuses stay independent", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "T", requiresHumanReview: true });
    for (const s of ["READY", "QUEUED"] as const) tasks.updateStatus(project.id, task.id, { status: s }, human);
    tasks.updateStatus(project.id, task.id, { status: "IN_PROGRESS" }, ai);
    tasks.requestReview(project.id, task.id, { kind: "implementation" }, ai);
    const changes = tasks.recordReviewDecision(project.id, task.id, { decision: "CHANGES_REQUESTED", note: "fix naming" }, human);
    assert.equal(changes.status, "CHANGES_REQUESTED"); assert.equal(changes.reviewStatus, "CHANGES_REQUESTED");
    tasks.updateStatus(project.id, task.id, { status: "QUEUED" }, human);
    // A task can be COMPLETED but not DEPLOYED: complete after re-approval, deployment axis separate.
    tasks.updateStatus(project.id, task.id, { status: "IN_PROGRESS" }, ai);
    tasks.recordReviewDecision(project.id, task.id, { decision: "APPROVED" }, human);
    const done = tasks.updateStatus(project.id, task.id, { status: "COMPLETED" }, ai);
    assert.equal(done.status, "COMPLETED"); assert.equal(done.deploymentStatus, "NONE");
    const deploying = tasks.setDeploymentStatus(project.id, task.id, { deploymentStatus: "DEPLOYING" }, ai);
    assert.equal(deploying.status, "COMPLETED"); assert.equal(deploying.deploymentStatus, "DEPLOYING");
  } finally { close(); }
});
