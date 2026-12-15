import { z } from "zod";

// Priority levels P0 (critical) .. P4 (future).
export const taskPrioritySchema = z.enum(["P0", "P1", "P2", "P3", "P4"]);
export type TaskPriority = z.infer<typeof taskPrioritySchema>;

// The 16-state lifecycle. Transition rules and history are enforced in Phase 3; this is the
// canonical set of values the status may hold.
export const taskStatusValues = [
  "BACKLOG", "READY", "QUEUED", "IN_PROGRESS", "TESTING", "AI_REVIEW", "NEEDS_HUMAN_REVIEW",
  "CHANGES_REQUESTED", "BLOCKED", "COMPLETED", "DEPLOYING", "DEPLOYED", "FAILED", "PAUSED",
  "CANCELLED", "ROLLED_BACK",
] as const;
export const taskStatusSchema = z.enum(taskStatusValues);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

// Review and deployment are tracked on their own axes (decision D4) so a task can be, e.g.,
// COMPLETED but not DEPLOYED, or awaiting review without blocking its deployment record.
export const reviewStatusSchema = z.enum(["NONE", "REQUESTED", "APPROVED", "CHANGES_REQUESTED", "REJECTED"]);
export type ReviewStatus = z.infer<typeof reviewStatusSchema>;
export const deploymentStatusSchema = z.enum(["NONE", "PENDING", "DEPLOYING", "DEPLOYED", "FAILED", "ROLLED_BACK"]);
export type DeploymentStatus = z.infer<typeof deploymentStatusSchema>;

export const taskRunnerSchema = z.enum(["claude", "codex", "cursor", "auto"]);
export const taskEnvironmentSchema = z.enum(["desktop", "cloud", "auto"]);

const optionalTimestamp = z.number().int().nonnegative().nullable().optional();

// Human-editable specification + configuration. Lifecycle fields (status, progress, blocker,
// branch, PR) are mutated by dedicated methods/tools, not this editor payload.
export const taskInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20000).default(""),
  spec: z.string().max(100000).default(""),
  acceptanceCriteria: z.string().max(20000).default(""),
  systemPrompt: z.string().max(20000).default(""),
  priority: taskPrioritySchema.default("P2"),
  repositoryId: z.string().min(1).nullable().optional(),
  assignedRunner: taskRunnerSchema.default("auto"),
  model: z.string().trim().max(60).default(""),
  reasoningEffort: z.string().trim().max(20).default(""),
  executionEnvironment: taskEnvironmentSchema.default("auto"),
  scheduledStartAt: optionalTimestamp,
  deadlineAt: optionalTimestamp,
  maxExecutionMs: z.number().int().positive().nullable().optional(),
  maxAttempts: z.number().int().min(1).max(20).default(3),
  requiresHumanReview: z.boolean().default(false),
  requiresDeployment: z.boolean().default(false),
  dependencies: z.array(z.string().min(1)).max(100).default([]),
});
export type TaskInput = z.infer<typeof taskInputSchema>;

export const taskUpdateSchema = taskInputSchema.extend({
  expectedRevision: z.number().int().positive(),
  reason: z.string().trim().max(1000).default("Edited task."),
});

export const taskReorderSchema = z.object({ afterTaskId: z.string().min(1).nullable().default(null) });
export const taskCommentSchema = z.object({ body: z.string().trim().min(1).max(8000) });
export const taskArchiveSchema = z.object({ expectedRevision: z.number().int().positive() });

export type Task = {
  id: string;
  projectId: string;
  repositoryId: string | null;
  seq: number;
  title: string;
  description: string;
  spec: string;
  acceptanceCriteria: string;
  systemPrompt: string;
  priority: TaskPriority;
  status: TaskStatus;
  reviewStatus: ReviewStatus;
  deploymentStatus: DeploymentStatus;
  assignedRunner: z.infer<typeof taskRunnerSchema>;
  model: string;
  reasoningEffort: string;
  executionEnvironment: z.infer<typeof taskEnvironmentSchema>;
  scheduledStartAt: number | null;
  deadlineAt: number | null;
  maxExecutionMs: number | null;
  maxAttempts: number;
  requiresHumanReview: boolean;
  requiresDeployment: boolean;
  progress: number;
  blocker: string | null;
  gitBranch: string | null;
  pullRequest: string | null;
  orderKey: number;
  specRevision: number;
  activeSnapshotId: string | null;
  archivedAt: number | null;
  cancelledAt: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  dependencies: string[];
};

export type TaskSpecRevision = {
  id: string; taskId: string; projectId: string; revision: number;
  title: string; description: string; spec: string; acceptanceCriteria: string; priority: TaskPriority;
  reason: string; actor: { kind: "user" | "session"; sessionId?: string; runId?: string }; createdAt: number;
};

export type TaskSpecSnapshot = {
  id: string; taskId: string; projectId: string; specRevision: number;
  title: string; description: string; spec: string; acceptanceCriteria: string; priority: TaskPriority; createdAt: number;
};

export type TaskComment = {
  id: string; taskId: string; projectId: string;
  authorKind: "user" | "session"; sessionId: string | null; runId: string | null; body: string; createdAt: number;
};

// --- Phase 3: lifecycle -------------------------------------------------------------------
// Allowed status transitions. Luma validates every move server-side; an AI session reporting
// a status it is not permitted to set (or an impossible transition) is rejected.
export const taskStatusTransitions: Record<TaskStatus, TaskStatus[]> = {
  BACKLOG: ["READY", "QUEUED", "CANCELLED"],
  READY: ["QUEUED", "BACKLOG", "CANCELLED"],
  QUEUED: ["IN_PROGRESS", "READY", "PAUSED", "CANCELLED"],
  IN_PROGRESS: ["TESTING", "AI_REVIEW", "NEEDS_HUMAN_REVIEW", "CHANGES_REQUESTED", "BLOCKED", "COMPLETED", "DEPLOYING", "FAILED", "PAUSED"],
  TESTING: ["AI_REVIEW", "NEEDS_HUMAN_REVIEW", "IN_PROGRESS", "COMPLETED", "DEPLOYING", "BLOCKED", "FAILED"],
  AI_REVIEW: ["NEEDS_HUMAN_REVIEW", "CHANGES_REQUESTED", "IN_PROGRESS", "COMPLETED", "DEPLOYING", "BLOCKED", "FAILED"],
  NEEDS_HUMAN_REVIEW: ["CHANGES_REQUESTED", "COMPLETED", "DEPLOYING", "IN_PROGRESS", "BLOCKED", "FAILED", "CANCELLED"],
  CHANGES_REQUESTED: ["QUEUED", "READY", "IN_PROGRESS", "CANCELLED"],
  BLOCKED: ["IN_PROGRESS", "QUEUED", "READY", "FAILED", "CANCELLED"],
  COMPLETED: ["DEPLOYING", "DEPLOYED", "IN_PROGRESS", "ROLLED_BACK"],
  DEPLOYING: ["DEPLOYED", "NEEDS_HUMAN_REVIEW", "BLOCKED", "FAILED", "ROLLED_BACK"],
  DEPLOYED: ["ROLLED_BACK", "COMPLETED"],
  FAILED: ["QUEUED", "READY", "IN_PROGRESS", "CANCELLED"],
  PAUSED: ["QUEUED", "IN_PROGRESS", "READY", "CANCELLED"],
  CANCELLED: ["BACKLOG"],
  ROLLED_BACK: ["QUEUED", "IN_PROGRESS", "READY", "FAILED", "CANCELLED"],
};

export const taskLifecycleKinds = ["create", "status", "progress", "blocker", "review_request", "review_decision", "result", "tests", "deployment"] as const;
export type TaskLifecycleKind = (typeof taskLifecycleKinds)[number];

export const statusUpdateSchema = z.object({ status: taskStatusSchema, note: z.string().max(4000).default("") });
export const progressUpdateSchema = z.object({ progress: z.number().int().min(0).max(100), note: z.string().max(4000).default("") });
export const blockerReportSchema = z.object({ blocker: z.string().trim().min(1).max(4000), note: z.string().max(4000).default("") });
export const reviewRequestSchema = z.object({ kind: z.string().trim().max(60).default("implementation"), note: z.string().max(4000).default("") });
export const reviewDecisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED", "CHANGES_REQUESTED"]), note: z.string().max(4000).default(""),
  finish: z.boolean().default(false), expectedRevision: z.number().int().positive().optional(),
});
export const resultSubmitSchema = z.object({ summary: z.string().trim().min(1).max(8000), status: taskStatusSchema.optional(), note: z.string().max(4000).default("") });
export const testsReportSchema = z.object({ passed: z.boolean(), summary: z.string().trim().min(1).max(8000), evidence: z.string().max(8000).default("") });
export const deploymentStatusUpdateSchema = z.object({ deploymentStatus: deploymentStatusSchema, note: z.string().max(4000).default("") });

export type TaskStatusEvent = {
  id: string; taskId: string; projectId: string; kind: TaskLifecycleKind;
  fromStatus: TaskStatus | null; toStatus: TaskStatus;
  reviewStatus: ReviewStatus; deploymentStatus: DeploymentStatus; progress: number;
  note: string; actor: { kind: "user" | "session"; sessionId?: string; runId?: string }; createdAt: number;
};

export type TaskListFilter = {
  status?: TaskStatus; priority?: TaskPriority; repositoryId?: string; assignedRunner?: string;
  query?: string; includeArchived?: boolean; includeCancelled?: boolean; limit?: number; offset?: number;
};

// --- Phase 6: luma-tasks MCP tool input schemas -------------------------------------------
// The server supplies project/session/run/execution identity; the model may only optionally
// name a taskId (which the server validates against the run's project and current assignment).
const taskIdField = { taskId: z.string().min(1).optional() };
export const taskToolSchemas = {
  project_list: z.object({}).strict(),
  project_get: z.object({}).strict(),
  project_get_context: z.object({}).strict(),
  project_get_instructions: z.object({}).strict(),
  project_get_architecture: z.object({}).strict(),
  project_get_infrastructure: z.object({}).strict(),
  task_list: z.object({ status: taskStatusSchema.optional(), priority: taskPrioritySchema.optional(), repositoryId: z.string().optional(), query: z.string().max(200).optional(), includeArchived: z.boolean().optional(), limit: z.number().int().positive().max(200).optional() }).strict(),
  task_get: z.object({ taskId: z.string().min(1) }).strict(),
  task_get_current: z.object({}).strict(),
  task_get_spec: z.object({ ...taskIdField }).strict(),
  task_get_history: z.object({ ...taskIdField }).strict(),
  task_create: taskInputSchema.strict(),
  task_update_status: z.object({ ...taskIdField, status: taskStatusSchema, note: z.string().max(4000).optional() }).strict(),
  task_update_progress: z.object({ ...taskIdField, progress: z.number().int().min(0).max(100), note: z.string().max(4000).optional() }).strict(),
  task_add_comment: z.object({ ...taskIdField, body: z.string().trim().min(1).max(8000) }).strict(),
  task_report_blocker: z.object({ ...taskIdField, blocker: z.string().trim().min(1).max(4000), note: z.string().max(4000).optional() }).strict(),
  task_request_review: z.object({ ...taskIdField, kind: z.string().max(60).optional(), note: z.string().max(4000).optional() }).strict(),
  task_submit_result: z.object({ ...taskIdField, summary: z.string().trim().min(1).max(8000), status: taskStatusSchema.optional(), note: z.string().max(4000).optional() }).strict(),
  task_report_tests: z.object({ ...taskIdField, passed: z.boolean(), summary: z.string().trim().min(1).max(8000), evidence: z.string().max(8000).optional() }).strict(),
} as const;
export type TaskToolName = keyof typeof taskToolSchemas;

// Read-only tools remain available in plan/ask mode and when memory/writes are disabled.
export const taskReadOnlyTools: TaskToolName[] = [
  "project_list", "project_get", "project_get_context", "project_get_instructions", "project_get_architecture",
  "project_get_infrastructure", "task_list", "task_get", "task_get_current", "task_get_spec", "task_get_history",
];

// --- Phase 4/5: orchestrator config & executions ------------------------------------------
export const executionRunnerSchema = z.enum(["claude", "codex", "cursor"]);
export const executionConfigSchema = z.object({
  enabled: z.boolean().default(false),
  paused: z.boolean().default(false),
  emergencyStopped: z.boolean().default(false),
  maxConcurrentTasks: z.number().int().min(1).max(64).default(3),
  maxConcurrentPerProject: z.number().int().min(1).max(32).default(1),
  workers: z.object({
    claude: z.number().int().min(0).max(32).default(2),
    codex: z.number().int().min(0).max(32).default(1),
    cursor: z.number().int().min(0).max(32).default(0),
  }).default({}),
  environmentLimits: z.object({
    desktop: z.number().int().min(0).max(32).default(8),
    cloud: z.number().int().min(0).max(32).default(8),
  }).default({}),
  schedule: z.object({
    enabled: z.boolean().default(false),
    timezone: z.string().default("UTC"),
    start: z.string().regex(/^\d{2}:\d{2}$/).default("22:00"),
    end: z.string().regex(/^\d{2}:\d{2}$/).default("06:00"),
    days: z.array(z.number().int().min(0).max(6)).default([0, 1, 2, 3, 4, 5, 6]),
  }).default({}),
  retry: z.object({ maxAttempts: z.number().int().min(1).max(10).default(3) }).default({}),
  executionTimeoutMs: z.number().int().positive().default(3_600_000),
  reservedManualSlots: z.number().int().min(0).max(32).default(1),
  finishRunningTasksAfterHours: z.boolean().default(true),
  defaultRunner: executionRunnerSchema.default("claude"),
  // Autonomous workers run with these permissions, independent of any manual/unrestricted
  // runner settings. Conservative defaults; production/destructive work still needs approval.
  autonomousSandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).default("workspace-write"),
  autonomousApprovalPolicy: z.enum(["untrusted", "on-failure", "on-request", "never"]).default("never"),
});
export type ExecutionConfig = z.infer<typeof executionConfigSchema>;

export const executionStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "stopped", "timed_out", "orphaned"]);
export type ExecutionStatus = z.infer<typeof executionStatusSchema>;

export type TaskExecution = {
  id: string; taskId: string; projectId: string; attempt: number;
  runner: z.infer<typeof executionRunnerSchema>; model: string; reasoningEffort: string; environment: "desktop" | "cloud";
  status: ExecutionStatus; runId: string | null; sessionId: string | null; snapshotId: string | null;
  branch: string | null; worktreePath: string | null;
  leaseOwner: string; leaseExpiresAt: number; heartbeatAt: number;
  startedAt: number | null; finishedAt: number | null; error: string | null; resultSummary: string | null;
  createdAt: number; updatedAt: number;
};

export type ResourceLock = { id: string; projectId: string | null; key: string; holderExecutionId: string; acquiredAt: number; expiresAt: number };
