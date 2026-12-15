import test from "node:test";
import assert from "node:assert/strict";
import { TASK_STAGES, getTaskStage, taskStageDetail, taskStatusValues, type Task, type TaskStatus } from "@luma/shared";

const task = (status: TaskStatus, extra: Partial<Task> = {}) => ({ status, archivedAt: null, reviewStatus: "NONE", deploymentStatus: "NONE", requiresHumanReview: false, requiresDeployment: false, ...extra }) as Task;

test("every lifecycle status has a deliberate board destination; cancelled tasks stay outside the board", () => {
  assert.deepEqual(TASK_STAGES.map(stage => stage.label), ["To do", "Working", "Needs you", "Done"]);
  const expected = { BACKLOG: "todo", READY: "todo", PAUSED: "todo", QUEUED: "working", IN_PROGRESS: "working", TESTING: "working", AI_REVIEW: "working", DEPLOYING: "working", NEEDS_HUMAN_REVIEW: "needs-you", CHANGES_REQUESTED: "needs-you", BLOCKED: "needs-you", FAILED: "needs-you", ROLLED_BACK: "needs-you", COMPLETED: "done", DEPLOYED: "done", CANCELLED: null };
  for (const status of taskStatusValues) assert.equal(getTaskStage(task(status)), expected[status], status);
  assert.equal(getTaskStage(task("IN_PROGRESS", { archivedAt: 1 })), null);
});

test("required review and deployment cannot be presented as Done prematurely", () => {
  assert.equal(getTaskStage(task("COMPLETED", { requiresHumanReview: true })), "needs-you");
  assert.equal(getTaskStage(task("COMPLETED", { requiresDeployment: true })), "needs-you");
  assert.equal(getTaskStage(task("COMPLETED", { deploymentStatus: "FAILED" })), "needs-you");
  assert.equal(getTaskStage(task("DEPLOYED", { requiresHumanReview: true, reviewStatus: "REQUESTED" })), "needs-you");
  assert.equal(getTaskStage(task("COMPLETED", { requiresHumanReview: true, reviewStatus: "APPROVED", requiresDeployment: true, deploymentStatus: "DEPLOYED" })), "done");
  assert.equal(getTaskStage(task("NEEDS_HUMAN_REVIEW", { requiresDeployment: true, reviewStatus: "APPROVED" })), "todo");
});

test("queuing a next attempt preserves the visible current worker and stale old deployment facts do not hide new work", () => {
  assert.equal(getTaskStage(task("READY"), true), "working");
  assert.equal(getTaskStage(task("READY"), false), "todo");
  assert.match(taskStageDetail(task("READY"), true), /Current run continues/);
  assert.equal(getTaskStage(task("IN_PROGRESS", { deploymentStatus: "FAILED" })), "working");
  assert.equal(taskStageDetail(task("QUEUED")), "Waiting to start");
  assert.equal(taskStageDetail(task("NEEDS_HUMAN_REVIEW")), "Awaiting your review");
});
