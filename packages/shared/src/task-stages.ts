import type { Task } from "./tasks.js";

export const TASK_STAGES = [
  { id: "todo", label: "To do" },
  { id: "working", label: "Working" },
  { id: "needs-you", label: "Needs you" },
  { id: "done", label: "Done" },
] as const;
export type TaskStage = (typeof TASK_STAGES)[number]["id"];
type StageTask = Pick<Task, "status" | "reviewStatus" | "deploymentStatus" | "requiresHumanReview" | "requiresDeployment" | "archivedAt">;

// Presentation groups only: preserve the engine's transitions, audit trail and approval gates.
export function getTaskStage(task: StageTask, active = false): TaskStage | null {
  if (task.archivedAt !== null || task.status === "CANCELLED") return null;
  if (task.status === "READY" && active) return "working";
  if (["BACKLOG", "READY", "PAUSED"].includes(task.status)) return "todo";
  if (["BLOCKED", "FAILED", "ROLLED_BACK", "CHANGES_REQUESTED"].includes(task.status)) return "needs-you";
  if (task.status === "NEEDS_HUMAN_REVIEW") {
    return task.reviewStatus === "APPROVED" && task.requiresDeployment && task.deploymentStatus !== "DEPLOYED" ? "todo" : "needs-you";
  }
  if (["QUEUED", "IN_PROGRESS", "TESTING", "AI_REVIEW", "DEPLOYING"].includes(task.status)) return "working";
  if (task.requiresHumanReview && task.reviewStatus !== "APPROVED") return "needs-you";
  if (["FAILED", "ROLLED_BACK"].includes(task.deploymentStatus)) return "needs-you";
  if (task.requiresDeployment && task.deploymentStatus !== "DEPLOYED" && task.status !== "DEPLOYED") return "needs-you";
  return "done";
}

export function taskStageDetail(task: StageTask, active = false): string {
  if (task.status === "CANCELLED") return "Cancelled";
  if (task.archivedAt !== null) return "Archived";
  if (task.status === "READY" && active) return "Current run continues · next run ready";
  if (task.status === "NEEDS_HUMAN_REVIEW") return task.reviewStatus === "APPROVED" ? "Approved · ready to continue" : "Awaiting your review";
  const labels: Partial<Record<Task["status"], string>> = {
    BACKLOG: "Not started", READY: "Ready to start", PAUSED: "Paused", QUEUED: "Waiting to start",
    IN_PROGRESS: "In progress", TESTING: "Testing", AI_REVIEW: "Checking results", DEPLOYING: "Deploying",
    BLOCKED: "Information or access needed", FAILED: "Run failed", ROLLED_BACK: "Deployment rolled back",
    CHANGES_REQUESTED: "Changes requested",
  };
  if (labels[task.status]) return labels[task.status]!;
  if (getTaskStage(task, active) === "needs-you") {
    if (task.requiresHumanReview && task.reviewStatus !== "APPROVED") return "Awaiting your review";
    if (task.deploymentStatus === "FAILED") return "Deployment failed";
    if (task.deploymentStatus === "ROLLED_BACK") return "Deployment rolled back";
    return "Deployment still required";
  }
  return task.status === "DEPLOYED" || task.deploymentStatus === "DEPLOYED" ? "Deployed" : "Work completed";
}
