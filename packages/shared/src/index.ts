import { z } from "zod";
export * from "./projects.js";
export * from "./tasks.js";
export * from "./task-stages.js";
export * from "./knowledge.js";
export * from "./sync.js";
export * from "./remote.js";

export const runStatusSchema = z.enum(["queued", "running", "completed", "failed", "stopped"]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const sandboxSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
export type SandboxMode = z.infer<typeof sandboxSchema>;

export const approvalPolicySchema = z.enum(["untrusted", "on-failure", "on-request", "never"]);
export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;

export const runSourceTagSchema = z.enum(["in-app", "vscode", "cli", "exec", "other"]);
export type RunSourceTag = z.infer<typeof runSourceTagSchema>;

export const runRunnerSchema = z.enum(["codex", "claude", "cursor"]);
export type RunRunner = z.infer<typeof runRunnerSchema>;

export const cursorAgentModeSchema = z.enum(["agent", "plan", "ask"]);
export type CursorAgentMode = z.infer<typeof cursorAgentModeSchema>;

export const reasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

export const attachmentKindSchema = z.enum(["image", "text", "file"]);
export type AttachmentKind = z.infer<typeof attachmentKindSchema>;

export const attachmentRefSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mimeType: z.string().min(1),
  size: z.number().int().nonnegative(),
  kind: attachmentKindSchema,
  relativePath: z.string().min(1),
  uploadedAt: z.number().int().nonnegative(),
  storage: z.enum(["workspace", "luma"]).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  alt: z.string().optional(),
});
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

export const skillListItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  path: z.string().min(1),
  source: z.string().min(1),
  scope: z.string().min(1),
  runner: z.enum(["codex", "claude", "cursor"]).optional(),
  kind: z.enum(["skill", "command", "app"]).optional(),
  enabled: z.boolean().optional(),
  callable: z.boolean().optional(),
  command: z.string().optional(),
  pluginId: z.string().nullable().optional(),
  connectionUrl: z.string().optional(),
});
export type SkillListItem = z.infer<typeof skillListItemSchema>;

export const selectedSkillRefSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
});
export type SelectedSkillRef = z.infer<typeof selectedSkillRefSchema>;

export type SkillListResponse = {
  skills: SkillListItem[];
};

export type ExtensionPlugin = {
  id: string; name: string; description: string; version?: string; installed: boolean;
  enabled: boolean; scope: string; marketplace?: string;
};
export type ExtensionCatalog = {
  runner: RunRunner; host: "desktop" | "cloud"; profile: string; workspace: string;
  skills: SkillListItem[]; apps: SkillListItem[]; plugins: ExtensionPlugin[];
  updatedAt: number; errors: string[];
  extraSkillRoots?: string[];
};

export const agentListItemSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  path: z.string().min(1),
  promptPreview: z.string(),
  updatedAt: z.number().int().nonnegative(),
});
export type AgentListItem = z.infer<typeof agentListItemSchema>;

export const selectedAgentRefSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
});
export type SelectedAgentRef = z.infer<typeof selectedAgentRefSchema>;

export const agentScheduleTimeSchema = z.object({
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  timezone: z.literal("Asia/Tehran").default("Asia/Tehran"),
});
export type AgentScheduleTime = z.infer<typeof agentScheduleTimeSchema>;

export const agentScheduleStatusSchema = z.enum(["active", "paused"]);
export type AgentScheduleStatus = z.infer<typeof agentScheduleStatusSchema>;

export const agentScheduleExecutionStatusSchema = z.enum(["queued", "running", "completed", "failed", "stopped", "skipped"]);
export type AgentScheduleExecutionStatus = z.infer<typeof agentScheduleExecutionStatusSchema>;

export const agentScheduleSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  agentPath: z.string().min(1),
  agentName: z.string().min(1),
  status: agentScheduleStatusSchema,
  time: agentScheduleTimeSchema,
  nextRunAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastRunAt: z.number().int().nonnegative().nullable(),
  runConfig: z.object({
    projectId: z.string().min(1).nullable().optional(),
    runner: runRunnerSchema.default("codex"),
    workspace: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: reasoningEffortSchema.default("high"),
    sandbox: sandboxSchema,
    approvalPolicy: approvalPolicySchema,
    planMode: z.boolean().default(false).optional(),
    askMode: z.boolean().default(false).optional(),
    skills: z.array(selectedSkillRefSchema).max(20).default([]),
  }),
});
export type AgentSchedule = z.infer<typeof agentScheduleSchema>;

export const agentScheduleExecutionSchema = z.object({
  id: z.string().min(1),
  scheduleId: z.string().min(1),
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  status: agentScheduleExecutionStatusSchema,
  scheduledFor: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().nullable(),
  completedAt: z.number().int().nonnegative().nullable(),
  sessionId: z.string().nullable(),
  runId: z.string().nullable(),
  error: z.string().nullable(),
});
export type AgentScheduleExecution = z.infer<typeof agentScheduleExecutionSchema>;

export const createAgentScheduleSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  agentId: z.string().min(1),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  runner: runRunnerSchema.default("codex"),
  workspace: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: reasoningEffortSchema.default("high"),
  sandbox: sandboxSchema,
  approvalPolicy: approvalPolicySchema,
  planMode: z.boolean().default(false).optional(),
  askMode: z.boolean().default(false).optional(),
  skills: z.array(selectedSkillRefSchema).max(20).default([]),
});
export type CreateAgentScheduleInput = z.infer<typeof createAgentScheduleSchema>;

export const updateAgentScheduleSchema = z
  .object({
    status: agentScheduleStatusSchema.optional(),
    model: z.string().min(1).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
  })
  .refine(
    (value) =>
      value.status !== undefined
      || value.model !== undefined
      || value.reasoningEffort !== undefined
      || value.hour !== undefined
      || value.minute !== undefined,
    { message: "No schedule updates provided" },
  );
export type UpdateAgentScheduleInput = z.infer<typeof updateAgentScheduleSchema>;

export type SkillSyncResult = {
  copied: string[];
  updated: string[];
  conflicts: Array<{ slug: string; sourcePath: string; targetPath: string; reason: string }>;
  errors: Array<{ slug: string; sourcePath: string; message: string }>;
};

export type AgentScheduleListResponse = {
  agents: AgentListItem[];
  schedules: AgentSchedule[];
  upcoming: AgentSchedule[];
  executions: AgentScheduleExecution[];
  skillSync: SkillSyncResult;
};

export type AgentListResponse = {
  agents: AgentListItem[];
  skillSync: SkillSyncResult;
};

export const runConfigSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  memorySessionId: z.string().optional(),
  // Set by the autonomous task orchestrator (Phase 4) so the luma-tasks MCP scopes the run to
  // its assigned task/execution. Absent for ordinary chat sessions.
  taskId: z.string().min(1).nullable().optional(),
  executionId: z.string().min(1).nullable().optional(),
  runner: runRunnerSchema.default("codex"),
  workspace: z.string().min(1),
  prompt: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: reasoningEffortSchema.default("high"),
  sandbox: sandboxSchema,
  approvalPolicy: approvalPolicySchema,
  planMode: z.boolean().default(false),
  askMode: z.boolean().default(false),
  sessionId: z.string().optional(),
  attachments: z.array(attachmentRefSchema).max(10).default([]),
  skills: z.array(selectedSkillRefSchema).max(20).default([]),
  agents: z.array(selectedAgentRefSchema).max(10).default([]),
});
export type RunConfig = z.infer<typeof runConfigSchema>;

export const startRunSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  runner: runRunnerSchema.default("codex"),
  prompt: z.string().min(1),
  workspace: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: reasoningEffortSchema.default("high"),
  sandbox: sandboxSchema.default("read-only"),
  approvalPolicy: approvalPolicySchema.default("on-request"),
  planMode: z.boolean().default(false),
  askMode: z.boolean().default(false),
  sessionId: z.string().optional(),
  attachments: z.array(attachmentRefSchema).max(10).default([]),
  skills: z.array(selectedSkillRefSchema).max(20).default([]),
  agents: z.array(selectedAgentRefSchema).max(10).default([]),
});
export type StartRunInput = z.infer<typeof startRunSchema>;

export const sendMessageSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  clientMessageId: z.string().min(1),
  sessionId: z.string().optional(),
  text: z.string().min(1),
  runner: runRunnerSchema.default("codex"),
  workspace: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: reasoningEffortSchema.default("high"),
  sandbox: sandboxSchema.default("read-only"),
  approvalPolicy: approvalPolicySchema.default("on-request"),
  planMode: z.boolean().default(false),
  askMode: z.boolean().default(false),
  attachments: z.array(attachmentRefSchema).max(10).default([]),
  skills: z.array(selectedSkillRefSchema).max(20).default([]),
  agents: z.array(selectedAgentRefSchema).max(10).default([]),
});
export type SendMessageInput = z.infer<typeof sendMessageSchema>;

export const rerunSchema = z.object({
  sandbox: sandboxSchema.optional(),
  approvalPolicy: approvalPolicySchema.optional(),
});
export type RerunInput = z.infer<typeof rerunSchema>;

export const setWorkspaceSchema = z.object({
  workspace: z.string().min(1),
  persist: z.boolean().optional().default(true),
});
export type SetWorkspaceInput = z.infer<typeof setWorkspaceSchema>;

export type RunEventEntry = {
  id: string;
  at: number;
  source: "stdout" | "stderr" | "system";
  text?: string;
  payload?: Record<string, unknown>;
};

export type RunRecord = {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: RunStatus;
  config: RunConfig;
  sessionId: string | null;
  threadId: string | null;
  summary: string;
  events: RunEventEntry[];
  lastError: string | null;
  changedFiles: string[];
  archivedAt: number | null;
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
  } | null;
};

export type TokenUsageSummary = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
};

export type SessionTokenUsageResponse = {
  usage: TokenUsageSummary | null;
};

export type ApprovalQueueItem = {
  id: string;
  runId: string;
  createdAt: number;
  kind?: "rerun" | "claude_permission";
  reason: string;
  suggestedSandbox: SandboxMode;
  suggestedApprovalPolicy: ApprovalPolicy;
  command: string | null;
  toolName?: string;
  toolUseId?: string;
  status: "pending" | "accepted" | "dismissed";
};

export type WorkspaceOption = {
  id: string;
  name: string;
  path: string;
  source: "config-default" | "config-repo" | "manual";
};

export type SessionHistoryEntry = {
  id: string;
  timestamp: string;
  cwd: string;
  source: string;
  model?: string;
  cliVersion?: string;
  summary: string;
};

export type SessionTranscriptEntry = {
  key: string;
  role: "user" | "assistant";
  text: string;
  at: number;
};

export type SessionTranscriptResponse = {
  session: SessionHistoryEntry;
  entries: SessionTranscriptEntry[];
};

export type RunListItem = {
  projectId?: string | null;
  id: string;
  name: string;
  status: RunStatus;
  updatedAt: number;
  runner: RunRunner;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sourceTag: RunSourceTag;
  sourceRaw: string;
  sessionId: string;
  latestRunId: string | null;
  runCount: number;
  workspace: string;
  historyOnly: boolean;
};

export type RunMessageFileChange = {
  kind: string;
  path: string;
  added: number;
  removed: number;
};

export type RunMessageEntry = {
  key: string;
  role: "user" | "assistant" | "tool" | "plan" | "system" | "error";
  title?: string;
  text: string;
  pending: boolean;
  at: number;
  attachments?: AttachmentRef[];
  meta?: {
    type?: "commandexecution" | "filechange" | "mcptoolcall" | "websearch";
    runId?: string;
    status?: string;
    command?: string;
    description?: string;
    output?: string;
    exitCode?: number | null;
    server?: string;
    tool?: string;
    query?: string;
    fileChanges?: RunMessageFileChange[];
    errorMessage?: string;
    path?: string;
    durationMs?: number;
  };
};

export type RunListResponse = {
  items: RunListItem[];
  nextCursor: string | null;
  approvals: ApprovalQueueItem[];
};

export type RunMessagesResponse = {
  runId: string;
  entries: RunMessageEntry[];
  nextCursor: string | null;
};

export type SessionListItem = {
  projectId?: string | null;
  id: string;
  title: string;
  status: RunStatus;
  updatedAt: number;
  runner: RunRunner;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sourceTag: RunSourceTag;
  sourceRaw: string;
  workspace: string;
  latestRunId: string | null;
  lastMessagePreview: string;
  messageCount: number;
  historyOnly: boolean;
  scheduled?: boolean;
  fromTask?: boolean;
  taskId?: string;
  taskExecutionAt?: number;
};

export type ChatMessage = {
  id: string;
  clientMessageId: string | null;
  sessionId: string;
  runId: string | null;
  role: "user" | "assistant" | "tool" | "plan" | "system" | "error";
  kind: "message" | "tool" | "plan" | "system" | "error";
  title?: string;
  text: string;
  createdAt: number;
  sequence: number;
  deliveryStatus: "pending" | "sent" | "failed" | "streaming";
  attachments: AttachmentRef[];
  meta?: {
    type?: "commandexecution" | "filechange" | "mcptoolcall" | "websearch";
    runId?: string;
    status?: string;
    command?: string;
    description?: string;
    output?: string;
    exitCode?: number | null;
    server?: string;
    tool?: string;
    query?: string;
    fileChanges?: RunMessageFileChange[];
    errorMessage?: string;
    path?: string;
    durationMs?: number;
  };
};

export type SessionListResponse = {
  projectCursors?: Record<string, string | null>;
  items: SessionListItem[];
  nextCursor: string | null;
  approvals: ApprovalQueueItem[];
};

export type SessionMessagesResponse = {
  sessionId: string;
  messages: ChatMessage[];
  nextCursor: string | null;
  latestRunId: string | null;
};

export type SendMessageAccepted = {
  sessionId: string;
  message: ChatMessage;
  queueStatus: "accepted" | "queued" | "retrying" | "failed";
  latestRunId: string | null;
};

export type TerminalSessionStatus = "running" | "stopped";

export type TerminalSessionSnapshot = {
  sessionId: string;
  status: TerminalSessionStatus;
  workspace: string;
  shell: string;
  pid: number | null;
  createdAt: number;
  updatedAt: number;
  output: string;
};

export type CursorModelInfo = {
  id: string;
  displayName?: string;
  supportsEffort?: boolean;
};

export type RunnerModelInfo = {
  id: string;
  displayName: string;
  resolvedModel?: string;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  supportsEffort?: boolean;
};

export type RunnerModelCatalog = {
  models: RunnerModelInfo[];
  source: "live" | "cache" | "fallback";
  updatedAt: number | null;
  checkedAt: number | null;
  refreshing: boolean;
  error: string | null;
  cliVersion: string | null;
};

export type RunnerModelCatalogs = Record<"codex" | "claude", RunnerModelCatalog>;

export type AppBootstrap = {
  defaults: {
    runner: RunRunner;
    model: string;
    codexModel: string;
    claudeModel: string;
    cursorModel: string;
    claudeEffortFlagSupported: boolean;
    claudeAvailable?: boolean;
    cursorAvailable: boolean;
    cursorModels: CursorModelInfo[];
    reasoningEffort: ReasoningEffort;
    sandbox: SandboxMode;
  };
  activeWorkspace: string;
  workspaces: WorkspaceOption[];
  runs: RunRecord[];
  approvals: ApprovalQueueItem[];
};

export type AppBootstrapLite = {
  defaults: {
    runner: RunRunner;
    model: string;
    codexModel: string;
    claudeModel: string;
    cursorModel: string;
    claudeEffortFlagSupported: boolean;
    claudeAvailable?: boolean;
    cursorAvailable: boolean;
    cursorModels: CursorModelInfo[];
    reasoningEffort: ReasoningEffort;
    sandbox: SandboxMode;
  };
  activeWorkspace: string;
  workspaces: WorkspaceOption[];
  approvals: ApprovalQueueItem[];
};

export type CodexCommandStatus = {
  command: string;
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type CodexTokenStatus = {
  source: "codex-login-status";
  remainingTokens: number | null;
  note: string | null;
};

export type CodexMcpStatusResponse = {
  at: number;
  mcp: CodexCommandStatus;
};

export type CodexAccountStatusResponse = {
  at: number;
  account: CodexCommandStatus;
  tokenStatus: CodexTokenStatus;
};

export type CodexSystemStatusResponse = {
  at: number;
  account: CodexCommandStatus;
  mcp: CodexCommandStatus;
  tokenStatus: CodexTokenStatus;
};

export type ApiError = {
  message: string;
};

export type ApiResponse<T> =
  | {
      ok: true;
      data: T;
    }
  | {
      ok: false;
      error: ApiError;
    };

export const sseEventKinds = [
  "project.updated",
  "memory.updated",
  "repository.updated",
  "task.updated",
  "knowledge.updated",
  "notification.created",
  "sync.updated",
  "run.started",
  "run.stdout",
  "run.stderr",
  "run.item",
  "run.approvalQueued",
  "run.completed",
  "run.failed",
  "run.stopped",
  "session.upsert",
  "message.upsert",
  "message.failed",
  "message.ack",
  "outbox.updated",
  "terminal.started",
  "terminal.output",
  "terminal.stopped",
  "heartbeat",
] as const;

export type SseEventKind = (typeof sseEventKinds)[number];

export type SseEvent = {
  kind: SseEventKind;
  at: number;
  runId?: string;
  sessionId?: string;
  payload?: Record<string, unknown>;
};
