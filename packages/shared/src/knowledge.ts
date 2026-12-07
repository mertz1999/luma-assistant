import { z } from "zod";
import { taskPrioritySchema, type TaskPriority } from "./tasks.js";

// --- Phase 11: Backlog --------------------------------------------------------------------
export const backlogItemInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  note: z.string().max(8000).default(""),
  priority: taskPrioritySchema.default("P3"),
  repositoryId: z.string().min(1).nullable().optional(),
});
export const backlogItemUpdateSchema = backlogItemInputSchema.extend({ expectedRevision: z.number().int().positive() });
export type BacklogStatus = "open" | "converted" | "dismissed";
export type BacklogItem = {
  id: string; projectId: string; title: string; note: string; priority: TaskPriority; repositoryId: string | null;
  status: BacklogStatus; convertedTaskId: string | null; authorKind: "user" | "session"; revision: number; createdAt: number; updatedAt: number;
};

// --- Phase 10: Technical logs (append-only) -----------------------------------------------
export const technicalLogCategorySchema = z.enum([
  "code", "server", "pods", "kubernetes", "docker", "database", "api", "networking", "dns",
  "cicd", "dependencies", "infrastructure", "security", "deployment", "other",
]);
export const technicalLogInputSchema = z.object({
  taskId: z.string().min(1).nullable().optional(),
  repositoryId: z.string().min(1).nullable().optional(),
  environment: z.string().max(100).default(""),
  resource: z.string().trim().min(1).max(200),
  category: technicalLogCategorySchema.default("other"),
  previousState: z.string().max(8000).default(""),
  newState: z.string().max(8000).default(""),
  reason: z.string().trim().min(1).max(4000),
  result: z.string().max(4000).default(""),
  verification: z.string().max(8000).default(""),
  rollback: z.string().max(8000).default(""),
});
export type TechnicalLog = z.infer<typeof technicalLogInputSchema> & {
  id: string; projectId: string; authorKind: "user" | "session"; sessionId: string | null; runId: string | null; createdAt: number;
};

// --- Phase 10: Architecture decisions (revisioned) ----------------------------------------
export const decisionStatusSchema = z.enum(["proposed", "accepted", "superseded", "deprecated"]);
export const decisionInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  context: z.string().max(12000).default(""),
  decision: z.string().trim().min(1).max(12000),
  reason: z.string().max(12000).default(""),
  alternatives: z.string().max(12000).default(""),
  consequences: z.string().max(12000).default(""),
  relatedTaskIds: z.array(z.string().min(1)).max(100).default([]),
  status: decisionStatusSchema.default("accepted"),
});
export const decisionUpdateSchema = decisionInputSchema.extend({ expectedRevision: z.number().int().positive() });
export type ArchitectureDecision = z.infer<typeof decisionInputSchema> & {
  id: string; projectId: string; seq: number; authorKind: "user" | "session"; revision: number; createdAt: number; updatedAt: number;
};

// --- Phase 12: Deployments (append-only history) ------------------------------------------
export const deploymentResultSchema = z.enum(["pending", "deploying", "succeeded", "failed", "rolled_back"]);
export const deploymentInputSchema = z.object({
  taskId: z.string().min(1).nullable().optional(),
  repositoryId: z.string().min(1).nullable().optional(),
  environment: z.string().trim().min(1).max(100),
  commitHash: z.string().max(100).default(""),
  version: z.string().max(100).default(""),
  status: deploymentResultSchema.default("succeeded"),
  result: z.string().max(4000).default(""),
  healthChecks: z.string().max(8000).default(""),
  rollbackInfo: z.string().max(8000).default(""),
  url: z.string().max(500).default(""),
});
export type Deployment = z.infer<typeof deploymentInputSchema> & {
  id: string; projectId: string; authorKind: "user" | "session"; sessionId: string | null; runId: string | null; createdAt: number;
};

// --- Phase 12: Approvals (AI requests, human decides) -------------------------------------
export const approvalKindSchema = z.enum(["implementation", "architecture", "spec_ambiguity", "infrastructure", "security", "deployment", "blocked", "other"]);
export const approvalRequestSchema = z.object({
  taskId: z.string().min(1).nullable().optional(),
  executionId: z.string().min(1).nullable().optional(),
  kind: approvalKindSchema.default("implementation"),
  summary: z.string().trim().min(1).max(8000),
  proposedAction: z.string().max(4000).default(""),
  taskRevision: z.number().int().positive().nullable().optional(),
});
export const approvalDecisionSchema = z.object({ decision: z.enum(["approved", "rejected", "changes_requested"]), note: z.string().max(4000).default("") });
export type ApprovalStatus = "requested" | "approved" | "rejected" | "changes_requested";
export type Approval = {
  id: string; projectId: string; taskId: string | null; executionId: string | null;
  kind: z.infer<typeof approvalKindSchema>; summary: string; proposedAction: string; taskRevision: number | null;
  status: ApprovalStatus; requestedByKind: "user" | "session"; requestedSessionId: string | null; requestedRunId: string | null;
  note: string; decidedAt: number | null; revision: number; createdAt: number; updatedAt: number;
};

// --- MCP tool input schemas for the knowledge + execution tools (merged into luma-tasks) ---
export const knowledgeToolSchemas = {
  backlog_list: z.object({ status: z.enum(["open", "converted", "dismissed"]).optional(), query: z.string().max(200).optional(), limit: z.number().int().positive().max(200).optional() }).strict(),
  backlog_add: backlogItemInputSchema.strict(),
  backlog_update: backlogItemInputSchema.extend({ itemId: z.string().min(1), expectedRevision: z.number().int().positive() }).strict(),
  technical_log_add: technicalLogInputSchema.strict(),
  technical_log_search: z.object({ query: z.string().max(200).optional(), category: technicalLogCategorySchema.optional(), taskId: z.string().optional(), limit: z.number().int().positive().max(200).optional() }).strict(),
  decision_add: decisionInputSchema.strict(),
  decision_search: z.object({ query: z.string().max(200).optional(), status: decisionStatusSchema.optional(), limit: z.number().int().positive().max(200).optional() }).strict(),
  deployment_record: deploymentInputSchema.strict(),
  deployment_history: z.object({ taskId: z.string().optional(), environment: z.string().optional(), limit: z.number().int().positive().max(200).optional() }).strict(),
  request_approval: z.object({ kind: approvalKindSchema.optional(), summary: z.string().trim().min(1).max(8000), proposedAction: z.string().max(4000).optional(), taskRevision: z.number().int().positive().optional() }).strict(),
  execution_get_current: z.object({}).strict(),
  execution_get_history: z.object({ taskId: z.string().optional() }).strict(),
} as const;
export type KnowledgeToolName = keyof typeof knowledgeToolSchemas;
export const knowledgeReadOnlyTools: KnowledgeToolName[] = ["backlog_list", "technical_log_search", "decision_search", "deployment_history", "execution_get_current", "execution_get_history"];

// --- Phase 14: Notifications --------------------------------------------------------------
export const notificationKindSchema = z.enum([
  "task_completed", "task_deployed", "task_failed", "task_blocked", "review_requested", "deployment_failed", "sync_conflict",
]);
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export type NotificationStatus = "unread" | "read";
export type Notification = {
  id: string; projectId: string | null; taskId: string | null; kind: NotificationKind;
  title: string; body: string; link: string; status: NotificationStatus; dedupeKey: string | null; createdAt: number; readAt: number | null;
};
export type NotificationInput = {
  projectId?: string | null; taskId?: string | null; kind: NotificationKind;
  title: string; body?: string; link?: string; dedupeKey?: string | null;
};
