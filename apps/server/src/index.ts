import { latestTaskSessions, sessionPage, projectSessionPages } from "./session-list.js";
import fs from "node:fs";
import { RunCapacity } from "./run-capacity.js";
import { readEventTail, boundedEvents, writeBoundedStream } from "./memory-bounds.js";
import { ProjectStore, ProjectError } from "./project-store.js";
import { createProjectRouter, projectApiError } from "./project-api.js";
import { TaskStore } from "./task-store.js";
import { createTaskRouter } from "./task-api.js";
import { TaskRuntime } from "./task-runtime.js";
import { codexTasksArgs, claudeTasksConfig, ensureCursorTasksConfig } from "./runner-tasks.js";
import { OrchestratorStore } from "./orchestrator-store.js";
import { TaskOrchestrator } from "./orchestrator.js";
import { KnowledgeStore } from "./knowledge-store.js";
import { createKnowledgeRouter } from "./knowledge-api.js";
import { NotificationStore, Notifier } from "./notification-store.js";
import { WorktreeManager } from "./worktree.js";
import { SyncStore } from "./sync-store.js";
import { createSyncRouter } from "./sync-api.js";
import type { Notification, SyncEntityType } from "@luma/shared";
import { MemoryRuntime } from "./memory-runtime.js";
import { codexMemoryArgs, claudeMemoryConfig, ensureCursorMemoryConfig, scopedRunnerEnvironment } from "./runner-memory.js";
import { desktopMode, desktopWorkspaces, assertDesktopWorkspace, assertDesktopFile, desktopCommand, desktopDefaultSandbox, desktopProbeCommand, desktopRunnerEnvironment, inside } from "./desktop-policy.js";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import jwt from "jsonwebtoken";
import type { IPty } from "node-pty";
import { openMessageDatabase, type MessageDatabase } from "./message-db.js";
import { ModelCatalogService } from "./model-catalog.js";
import { ExtensionService, extensionId } from "./extensions.js";
import { NativeRpc } from "./native-rpc.js";
import { runCodexApp } from "./codex-app-run.js";
import { nativeRequests } from "./native-requests.js";
import { handleClaudeControl } from "./claude-control.js";
import { CloudSessions } from "./cloud-sessions.js";
import { RemoteRelay } from "./remote-relay.js";
import { createSpeechRouter } from "./speech.js";
import { CodexCommandLoop, codexExitStatus, codexInterruptedMessage, codexLoopStopMessage } from "./codex-run.js";
import { createSessionTelegramBridge, isSessionTelegramBridgeConfigured } from "./session-telegram-bridge.js";
import {
  approvalPolicySchema,
  attachmentRefSchema,
  createAgentScheduleSchema,
  rerunSchema,
  remoteCommandSchema,
  sendMessageSchema,
  setWorkspaceSchema,
  startRunSchema,
  updateAgentScheduleSchema,
  type ApiResponse,
  type AgentListItem,
  type AgentListResponse,
  type AgentSchedule,
  type AgentScheduleExecution,
  type AgentScheduleListResponse,
  type AgentScheduleTime,
  type ApprovalQueueItem,
  type AppBootstrap,
  type AppBootstrapLite,
  type AttachmentRef,
  type ChatMessage,
  type CodexAccountStatusResponse,
  type CodexCommandStatus,
  type CodexMcpStatusResponse,
  type CodexSystemStatusResponse,
  type CodexTokenStatus,
  type RunConfig,
  type ReasoningEffort,
  type RunListItem,
  type RunMessageEntry,
  type RunMessageFileChange,
  type RunEventEntry,
  type RunRecord,
  type RunRunner,
  type RunSourceTag,
  type SelectedAgentRef,
  type SelectedSkillRef,
  type SendMessageAccepted,
  type SendMessageInput,
  type CursorModelInfo,
  type SessionListItem,
  type SessionHistoryEntry,
  type SessionListResponse,
  type SessionMessagesResponse,
  type SessionTranscriptEntry,
  type SessionTranscriptResponse,
  type SessionTokenUsageResponse,
  type SkillSyncResult,
  type SkillListItem,
  type SkillListResponse,
  type SseEvent,
  type TerminalSessionSnapshot,
  type TokenUsageSummary,
  type WorkspaceOption,
  taskReadOnlyTools,
} from "@luma/shared";

const rootDir = path.resolve(process.env.LUMA_ROOT_DIR || process.env.INIT_CWD || process.cwd());
if (!desktopMode) dotenv.config({ path: path.resolve(rootDir, ".env") });
const dataDir = path.resolve(process.env.LUMA_DATA_DIR || path.join(rootDir, "data"));
// Safety net: never let this app's Claude fall back to the personal ~/.claude profile.
// If no isolated profile was configured (via .env or the desktop launcher), default to
// the app's own data/claude-home. Otherwise runnerProfile()/extensionService.profile and
// the spawned CLI env all fall back to ~/.claude, where concurrent Luma runs rotate the
// user's interactive-CLI OAuth token and log them out. An explicit CLAUDE_CONFIG_DIR wins.
if (!process.env.CLAUDE_CONFIG_DIR) process.env.CLAUDE_CONFIG_DIR = path.join(dataDir, "claude-home");
try { fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true }); } catch { /* best effort; downstream handles a missing profile */ }
const require = createRequire(import.meta.url);
const projectStore = new ProjectStore(path.join(dataDir, "projects.sqlite"));
const taskStore = new TaskStore(projectStore.db);
const knowledgeStore = new KnowledgeStore(projectStore.db);
const notificationStore = new NotificationStore(projectStore.db);
const syncStore = new SyncStore(projectStore.db);
const SYNC_DEVICE_ID = process.env.LUMA_DEVICE_ID || os.hostname();
syncStore.registerDevice({ id: SYNC_DEVICE_ID, name: SYNC_DEVICE_ID, kind: desktopMode ? "desktop" : "cloud" });
// Capture a local domain change into the sync change-log as a snapshot (best effort; never
// blocks the primary write). Machine paths / tokens are not part of these snapshots.
const emitSync = (entityType: SyncEntityType, projectId: string | null, entityId: string, revision: number, payload: Record<string, unknown> | null, deleted = false): void => {
  try { syncStore.recordChange(entityType, entityId, projectId, revision, payload, SYNC_DEVICE_ID, { deleted }); } catch (error) { console.error("[sync] emit failed", error); }
};
const memoryRuntime = new MemoryRuntime(projectStore);
const taskRuntime = new TaskRuntime(projectStore, taskStore, knowledgeStore);
const RUNNER_MCP_DIR = path.join(dataDir, "private-mcp");

const APP_STATE_PATH = path.resolve(dataDir, "ui-state.json");
const RUNS_PATH = path.resolve(dataDir, "runs.json");
const RUN_EVENTS_DIR = path.resolve(dataDir, "runs");
const AGENTS_DIR = path.resolve(rootDir, "agents");
const CLAUDE_BYPASS_AS_ROOT = process.env.CLAUDE_BYPASS_AS_ROOT === "1";
const REPO_SKILLS_DIR = path.resolve(rootDir, "skills");
const AGENT_SCHEDULES_PATH = path.resolve(dataDir, "agent-schedules.json");
const SESSION_INDEX_PATH = path.resolve(dataDir, "session-index.json");
const MESSAGE_STORE_META_PATH = path.resolve(dataDir, "message-store-meta.json");
const MESSAGE_OUTBOX_PATH = path.resolve(dataDir, "message-outbox.json");
const MESSAGE_LOG_DIR = path.resolve(dataDir, "messages");
const MESSAGE_DB_PATH = path.resolve(dataDir, "messages.sqlite");
const SESSION_IMAGE_DIR = path.resolve(dataDir, "session-images");

const API_PORT = Number(process.env.API_PORT || 9001);
const WEB_PORT = Number(process.env.WEB_PORT || 5175);
const HOST = process.env.HOST || "0.0.0.0";
const CODEX_PATH = process.env.CODEX_PATH || "codex";
const DEFAULT_RUNNER: RunRunner = normalizeDefaultRunner(process.env.DEFAULT_RUNNER);
const DEFAULT_CODEX_MODEL = process.env.DEFAULT_MODEL || process.env.CODEX_DEFAULT_MODEL || "gpt-5.6-sol";
const DEFAULT_CLAUDE_MODEL = process.env.CLAUDE_DEFAULT_MODEL || "sonnet";
const DEFAULT_CURSOR_MODEL = process.env.DEFAULT_CURSOR_MODEL || process.env.CURSOR_DEFAULT_MODEL || "composer-2.5";
const DEFAULT_MODEL = DEFAULT_RUNNER === "claude"
  ? DEFAULT_CLAUDE_MODEL
  : DEFAULT_RUNNER === "cursor"
    ? DEFAULT_CURSOR_MODEL
    : DEFAULT_CODEX_MODEL;
const CLAUDE_AUTH_MODE = process.env.CLAUDE_AUTH_MODE === "api_key" ? "api_key" : "oauth";
const CLAUDE_CODE_EXECUTABLE = resolveClaudeCodeExecutable(process.env.CLAUDE_CODE_EXECUTABLE);
const CURSOR_EXECUTABLE = resolveCursorExecutable(process.env.CURSOR_PATH || process.env.CURSOR_EXECUTABLE);
const CURSOR_API_KEY = (process.env.CURSOR_API_KEY || process.env.CURSOR_AUTH_TOKEN || "").trim();
const CURSOR_FORCE = process.env.CURSOR_FORCE !== "0";
const CURSOR_APPROVE_MCPS = process.env.CURSOR_APPROVE_MCPS !== "0";
const CURSOR_WORKTREE = process.env.CURSOR_WORKTREE === "1";
const DEFAULT_CURSOR_MODELS: CursorModelInfo[] = [
  { id: "composer-2.5", displayName: "Composer 2.5", supportsEffort: false },
  { id: "auto", displayName: "Auto", supportsEffort: false },
  { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", supportsEffort: true },
  { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportsEffort: true },
  { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", supportsEffort: true },
  { id: "gemini-3.1-pro", displayName: "Gemini 3.1 Pro", supportsEffort: true },
];
const DEFAULT_REASONING_EFFORT = normalizeReasoningEffort(process.env.DEFAULT_REASONING_EFFORT);
const DEFAULT_SANDBOX = resolveDefaultSandboxMode();
const MAX_CONCURRENT_RUNS = Number(process.env.MAX_CONCURRENT_RUNS || 8);
const minimumMemoryReserveMb = !desktopMode && process.env.NODE_ENV === "production" ? 768 : 0;
const runCapacity = new RunCapacity(path.join(dataDir, "run-capacity.json"), {
  maxConcurrentRuns: MAX_CONCURRENT_RUNS,
  reserveMemoryMb: Math.max(minimumMemoryReserveMb, Number(process.env.RUN_MEMORY_RESERVE_MB || 0)),
  memoryPerRunMb: Number(process.env.RUN_MEMORY_PER_RUN_MB || 512),
}, undefined, undefined, minimumMemoryReserveMb);
/**
 * Cursor often stays alive after the final reply (e.g. child servers).
 * Idle-complete is a fallback only when the turn looks settled (assistant
 * spoke after the last tool). Mid-tool-chain silence uses the longer stuck timeout.
 */
const CURSOR_IDLE_COMPLETE_MS = Math.max(60_000, Number(process.env.CURSOR_IDLE_COMPLETE_MS || 600_000));
const CURSOR_STUCK_COMPLETE_MS = Math.max(
  CURSOR_IDLE_COMPLETE_MS,
  Number(process.env.CURSOR_STUCK_COMPLETE_MS || 1_800_000),
);
const AUTH_PASSWORD = process.env.PASSWORD || process.env.APP_PASSWORD || "";
const AUTH_ENABLED = AUTH_PASSWORD.length > 0;
const AUTH_TOKEN_TTL_SECONDS = Number(process.env.AUTH_TOKEN_TTL_SECONDS || 24 * 60 * 60);
const JWT_SECRET = process.env.JWT_SECRET || AUTH_PASSWORD || "luma-assistant-default-jwt-secret";
const cloudSessions = AUTH_ENABLED && !desktopMode
  ? new CloudSessions(path.join(dataDir, "cloud-sessions.sqlite"), JWT_SECRET)
  : null;
const PLAN_MODE_FILE_PATH = path.resolve(rootDir, "plan.md");
const ATTACHMENT_STAGING_DIR = path.join(".agentic", "attachments");
const ATTACHMENT_MAX_BYTES = Number(process.env.ATTACHMENT_MAX_BYTES || 100 * 1024 * 1024);
const IMAGE_MCP_MAX_BYTES = Number(process.env.IMAGE_MCP_MAX_BYTES || 3 * 1024 * 1024);
const IMAGE_MCP_MAX_HEIGHT = Number(process.env.IMAGE_MCP_MAX_HEIGHT || 1200);
const ATTACHMENT_MAX_FILES = 10;
const RUN_LIST_PAGE_DEFAULT = Number(process.env.RUN_LIST_PAGE_DEFAULT || 60);
const RUN_LIST_PAGE_MAX = Number(process.env.RUN_LIST_PAGE_MAX || 200);
const RUN_MESSAGE_PAGE_SIZE = 30;
const SESSION_LIST_PAGE_DEFAULT = Number(process.env.SESSION_LIST_PAGE_DEFAULT || 60);
const SESSION_LIST_PAGE_MAX = Number(process.env.SESSION_LIST_PAGE_MAX || 200);
const SESSION_MESSAGE_PAGE_SIZE = 30;
/** Above this size, latest-page reads use a tail scan instead of full JSONL hydrate. */
const MESSAGE_LOG_FAST_PATH_BYTES = Math.max(64 * 1024, Number(process.env.MESSAGE_LOG_FAST_PATH_BYTES || 256 * 1024));
/** Chunk size when scanning a message log from the end. */
const MESSAGE_LOG_TAIL_CHUNK_BYTES = Math.max(32 * 1024, Number(process.env.MESSAGE_LOG_TAIL_CHUNK_BYTES || 256 * 1024));
/** Cap tool/text payload size returned in paged message APIs (full text stays on disk). */
const MESSAGE_PAGE_TEXT_MAX_CHARS = Math.max(1000, Number(process.env.MESSAGE_PAGE_TEXT_MAX_CHARS || 6000));
const MESSAGE_PAGE_BEFORE_ID_PREFIX = "id:";
const STORED_EVENT_TEXT_MAX_CHARS = Number(process.env.STORED_EVENT_TEXT_MAX_CHARS || 24000);
const RUNS_PERSIST_DEBOUNCE_MS = Number(process.env.RUNS_PERSIST_DEBOUNCE_MS || 750);
const SESSION_INDEX_PERSIST_DEBOUNCE_MS = Number(process.env.SESSION_INDEX_PERSIST_DEBOUNCE_MS || 500);
/** Max sessions that keep full message bodies in RAM (others stay index-only until opened). */
const MESSAGE_STORE_HOT_SESSIONS = Math.max(8, Number(process.env.MESSAGE_STORE_HOT_SESSIONS || 48));
/** Cap events retained in RAM per active run; full history stays on disk. */
const RUN_EVENTS_MEMORY_CAP = Math.max(100, Number(process.env.RUN_EVENTS_MEMORY_CAP || 400));
/** Auto-archive completed/failed/stopped runs older than this many days (0 disables). */
const RUN_RETENTION_DAYS = Math.max(0, Number(process.env.RUN_RETENTION_DAYS || 45));
const MESSAGE_OUTBOX_RETRY_DELAYS_MS = [1000, 3000, 10000];
const MESSAGE_STORE_SCHEMA_VERSION = 2;
const TEHRAN_TIMEZONE = "Asia/Tehran";
const LOCAL_SESSION_SOURCE = "luma-assistant";
const LEGACY_LOCAL_SESSION_SOURCE = "agentic-cli";
const MANAGED_SKILL_MARKER = ".luma-managed-skill.json";
const LEGACY_MANAGED_SKILL_MARKER = ".agentic-managed-skill.json";

const IMAGE_ATTACHMENT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const IMAGE_ATTACHMENT_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TEXT_ATTACHMENT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".xml",
  ".csv",
  ".tsv",
  ".log",
  ".svg",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hpp",
  ".cs",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".html",
  ".css",
  ".scss",
]);
const TEXT_ATTACHMENT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/yaml",
  "application/x-yaml",
  "application/csv",
  "application/x-sh",
  "image/svg+xml",
]);
const CLAUDE_PLAN_ALLOWED_TOOLS = ["Read", "Glob", "Grep"];
const CLAUDE_PLAN_DISALLOWED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "ExitPlanMode",
  "EnterPlanMode",
  "Task",
  "TaskOutput",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
  "KillShell",
  "Skill",
  "SlashCommand",
];

type ResolvedAttachment = {
  ref: AttachmentRef;
  absolutePath: string;
};

type ResolvedSkill = {
  item: SkillListItem;
  content: string;
};

type ResolvedAgent = {
  item: DiscoveredAgent;
  content: string;
};

type DiscoveredAgent = AgentListItem & {
  prompt: string;
};

type PersistedAgentScheduleState = {
  schedules: AgentSchedule[];
  executions: AgentScheduleExecution[];
};

type PersistedUiState = {
  activeWorkspace: string;
  manualWorkspaces: string[];
};

type CodexActiveRun = {
  runner: "codex";
  process: ChildProcess;
  stdoutBuffer: string;
  stopRequested: boolean;
  stopMessage?: string;
  turn?: "completed" | "failed" | "interrupted";
  cliError?: string;
  commands?: CodexCommandLoop;
};

type ClaudeActiveRun = {
  initialPrompt?: string;
  initTimer?: NodeJS.Timeout;
  runner: "claude";
  process: ChildProcess;
  stdoutBuffer: string;
  stderrBuffer: string;
  toolUses: Map<string, ClaudeToolUseInfo>;
  stopRequested: boolean;
};

type CursorActiveRun = {
  runner: "cursor";
  process: ChildProcess;
  stdoutBuffer: string;
  stderrBuffer: string;
  stopRequested: boolean;
  sawResult: boolean;
  streamText: string;
  /** Stable message id for the current assistant text segment (between tools). */
  streamItemId: string;
  streamSegment: number;
  lastActivityAt: number;
  /** Last time we received assistant text (streaming or final). */
  lastAssistantAt: number;
  /** Last time a tool_call started (0 if none). */
  lastToolStartedAt: number;
  pendingToolCallIds: Set<string>;
  sawAssistantOutput: boolean;
};

type ActiveRun = CodexActiveRun | ClaudeActiveRun | CursorActiveRun;

type ClaudeToolUseInfo = {
  itemType: "command_execution" | "mcp_tool_call";
  server?: string;
  tool?: string;
  command?: string;
  description?: string;
};

type ClaudePermissionDenial = {
  tool_use_id?: string;
  tool_name?: string;
  tool_input?: unknown;
};

type MessageStoreMeta = {
  schemaVersion: number;
  backfilledAt: number;
};

type SessionState = {
  item: SessionListItem;
  messages: ChatMessage[];
  messageIds: Map<string, number>;
  nextSequence: number;
  /** When false, `messages` is empty and must be loaded from disk before use. */
  messagesHydrated: boolean;
};

type OutboxStatus = "pending" | "processing" | "failed";

type MessageOutboxItem = {
  projectId?: string | null;
  id: string;
  sessionId: string;
  provisionalSession: boolean;
  messageId: string;
  clientMessageId: string;
  text: string;
  attachments: AttachmentRef[];
  workspace: string;
  runner: RunRunner;
  model: string;
  reasoningEffort: ReasoningEffort;
  sandbox: RunConfig["sandbox"];
  approvalPolicy: RunConfig["approvalPolicy"];
  planMode: boolean;
  askMode: boolean;
  skills: SelectedSkillRef[];
  agents: SelectedAgentRef[];
  attempts: number;
  status: OutboxStatus;
  nextAttemptAt: number | null;
  lastError: string | null;
  latestRunId: string | null;
  createdAt: number;
  updatedAt: number;
};


type RunLifecycleKind = "started" | "completed" | "failed" | "stopped" | "updated";

type RunLifecycleEvent = {
  kind: RunLifecycleKind;
  run: RunRecord;
  previous: RunRecord | null;
};

type RunParsedEvent = {
  runId: string;
  run: RunRecord;
  parsed: Record<string, unknown>;
};

type RunStderrEvent = {
  runId: string;
  run: RunRecord;
  text: string;
};

type ActiveTerminal =
  | {
      mode: "pty";
      pty: IPty;
      session: TerminalSessionSnapshot;
    }
  | {
      mode: "process";
      child: ChildProcess;
      session: TerminalSessionSnapshot;
    };

type NodePtyModule = {
  spawn: (
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: NodeJS.ProcessEnv;
    },
  ) => IPty;
};

const nodePty = loadNodePty();

const TERMINAL_HISTORY_MAX_CHARS = Number(process.env.TERMINAL_HISTORY_MAX_CHARS || 220000);

function runSessionId(run: RunRecord): string {
  return run.sessionId || run.threadId || run.id;
}

/** Prefer provider/local session ids; never invent a run-id session for projection. */
function runProjectionSessionId(run: RunRecord): string | null {
  const fromRun = run.sessionId || run.threadId;
  return fromRun && fromRun.trim() ? fromRun : null;
}

function normalizeRunRunner(input: unknown): RunRunner {
  if (input === "claude" || input === "cursor") return input;
  return "codex";
}

function normalizeDefaultRunner(input: unknown): RunRunner {
  return normalizeRunRunner(input);
}

function normalizeReasoningEffort(input: unknown): ReasoningEffort {
  return input === "low" || input === "medium" || input === "high" || input === "xhigh" || input === "max" || input === "ultra"
    ? input
    : "high";
}

function resolveClaudeCliEffort(effort: ReasoningEffort): "low" | "medium" | "high" | "xhigh" | "max" {
  // Claude Code accepts low/medium/high/xhigh/max. Codex-only values should not reach here.
  if (effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max") {
    return effort;
  }
  return "high";
}

function aggregateRunTokenUsage(runs: RunRecord[]): TokenUsageSummary | null {
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;

  for (const run of runs) {
    if (!run.usage) continue;
    hasUsage = true;
    inputTokens += run.usage.inputTokens ?? 0;
    outputTokens += run.usage.outputTokens ?? 0;
    cachedInputTokens += run.usage.cachedInputTokens ?? 0;
  }

  return hasUsage
    ? {
        inputTokens,
        outputTokens,
        cachedInputTokens,
        totalTokens: inputTokens + outputTokens,
      }
    : null;
}

function normalizeRunSourceTag(sourceRaw: string, historyOnly: boolean): RunSourceTag {
  if (!historyOnly) return "in-app";

  const normalized = sourceRaw.trim().toLowerCase();
  if (normalized === "vscode") return "vscode";
  if (normalized === "cli" || normalized === LEGACY_LOCAL_SESSION_SOURCE || normalized === LOCAL_SESSION_SOURCE) return "cli";
  if (normalized === "exec") return "exec";
  return "other";
}

function normalizeRunListName(raw: string, fallback: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback;

  const dashIndex = collapsed.indexOf("---");
  const trimmed = dashIndex >= 0 ? collapsed.slice(0, dashIndex).trim() : collapsed;
  const title = trimmed || fallback;
  return title.length > 160 ? `${title.slice(0, 157)}...` : title;
}

function encodeCursor(value: number): string {
  return Buffer.from(String(Math.max(0, Math.floor(value))), "utf8").toString("base64url");
}

function decodeCursor(input: unknown): number | null {
  if (typeof input !== "string" || !input.trim()) return null;
  try {
    const decoded = Buffer.from(input, "base64url").toString("utf8");
    const value = Number(decoded);
    return Number.isInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function clampListLimit(input: unknown, fallback = RUN_LIST_PAGE_DEFAULT, max = RUN_LIST_PAGE_MAX): number {
  const raw = typeof input === "string" ? Number(input) : Number(input ?? fallback);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.floor(raw), 1), max);
}

function truncateText(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  const hidden = input.length - maxChars;
  return `${input.slice(0, maxChars)}\n...[truncated ${hidden} chars]`;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(value, null, 2));
  await fs.promises.rename(tempPath, filePath);
}

function writeJsonAtomicSync(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
  fs.renameSync(tempPath, filePath);
}


function compactJsonForStorage(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > STORED_EVENT_TEXT_MAX_CHARS
      ? truncateText(value, STORED_EVENT_TEXT_MAX_CHARS)
      : value;
  }
  if (depth >= 5) return "[truncated depth]";
  if (Array.isArray(value)) {
    const capped = value.slice(0, 100).map((item) => compactJsonForStorage(item, depth + 1));
    if (value.length > capped.length) capped.push(`[truncated ${value.length - capped.length} items]`);
    return capped;
  }
  if (!isRecord(value)) return value;

  const next: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    next[key] = compactJsonForStorage(item, depth + 1);
    count += 1;
    if (count >= 100) {
      next.__truncated__ = `additional fields omitted (${Object.keys(value).length - count})`;
      break;
    }
  }
  return next;
}

function sanitizeStoredStdoutLine(line: string): string {
  if (line.length <= STORED_EVENT_TEXT_MAX_CHARS) return line;
  try {
    return JSON.stringify(compactJsonForStorage(JSON.parse(line) as unknown));
  } catch {
    return truncateText(line, STORED_EVENT_TEXT_MAX_CHARS);
  }
}

function normalizeAttachmentRefs(input: unknown): AttachmentRef[] {
  if (!Array.isArray(input)) return [];

  const next: AttachmentRef[] = [];
  for (const value of input) {
    const parsed = attachmentRefSchema.safeParse(value);
    if (parsed.success) next.push(parsed.data);
    if (next.length >= ATTACHMENT_MAX_FILES) break;
  }
  return next;
}

function normalizeSelectedSkillRefs(input: unknown): SelectedSkillRef[] {
  if (!Array.isArray(input)) return [];

  const next: SelectedSkillRef[] = [];
  const seen = new Set<string>();
  for (const value of input) {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.path !== "string") continue;
    const id = value.id.trim();
    const skillPath = value.path.trim();
    if (!id || !skillPath) continue;
    const key = `${id}\n${skillPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push({ id, path: skillPath });
    if (next.length >= 20) break;
  }
  return next;
}

function normalizeSelectedAgentRefs(input: unknown): SelectedAgentRef[] {
  if (!Array.isArray(input)) return [];

  const next: SelectedAgentRef[] = [];
  const seen = new Set<string>();
  for (const value of input) {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.path !== "string") continue;
    const id = value.id.trim();
    const agentPath = value.path.trim();
    if (!id || !agentPath) continue;
    const key = `${id}\n${agentPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push({ id, path: agentPath });
    if (next.length >= 10) break;
  }
  return next;
}

function normalizeMimeType(input: string | undefined): string {
  const raw = (input || "").split(";")[0]?.trim().toLowerCase();
  return raw || "application/octet-stream";
}

function classifyAttachment(name: string, mimeType: string): "image" | "text" | "file" {
  const normalizedMimeType = normalizeMimeType(mimeType);
  const extension = path.extname(name).toLowerCase();

  if (IMAGE_ATTACHMENT_MIME_TYPES.has(normalizedMimeType) || IMAGE_ATTACHMENT_EXTENSIONS.has(extension)) {
    return "image";
  }

  if (
    normalizedMimeType.startsWith("text/") ||
    TEXT_ATTACHMENT_MIME_TYPES.has(normalizedMimeType) ||
    TEXT_ATTACHMENT_EXTENSIONS.has(extension)
  ) {
    return "text";
  }

  return "file";
}

function sanitizeAttachmentName(input: string): string {
  const base = path.basename(input || "").trim();
  const safe = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 160);
  return safe || "attachment";
}

function ensurePathInsideWorkspace(workspace: string, targetPath: string): boolean {
  const relative = path.relative(workspace, targetPath);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function createStoredAttachmentRelativePath(workspace: string, attachmentId: string, name: string): string {
  const date = new Date();
  const dayStamp = [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
  const safeName = sanitizeAttachmentName(name);
  const absolutePath = path.join(workspace, ATTACHMENT_STAGING_DIR, dayStamp, `${attachmentId}_${safeName}`);
  const relative = path.relative(workspace, absolutePath);
  return relative.split(path.sep).join(path.posix.sep);
}

function resolveStoredAttachmentPath(workspace: string, relativePath: string): string {
  const absolutePath = path.resolve(workspace, relativePath);
  assertDesktopFile(workspace, absolutePath);
  if (!ensurePathInsideWorkspace(workspace, absolutePath)) {
    throw new Error(`Attachment path is outside the workspace: ${relativePath}`);
  }
  return absolutePath;
}

function createStoredSessionImageRelativePath(attachmentId: string, name: string): string {
  const date = new Date();
  const dayStamp = [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
  const safeName = sanitizeAttachmentName(name);
  return path.join("session-images", dayStamp, `${attachmentId}_${safeName}`).split(path.sep).join(path.posix.sep);
}

function resolveStoredSessionImagePath(relativePath: string): string {
  const absolutePath = path.resolve(dataDir, relativePath);
  const relative = path.relative(SESSION_IMAGE_DIR, absolutePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Image path is outside Luma image storage.");
  }
  return absolutePath;
}

function imageMimeFromBuffer(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 6 && (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

function imageDimensionsFromBuffer(buffer: Buffer): { width: number; height: number } | null {
  const mime = imageMimeFromBuffer(buffer);
  if (mime === "image/png" && buffer.length >= 24) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (mime === "image/gif" && buffer.length >= 10) {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (mime === "image/jpeg") {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) return null;
      if (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  if (mime === "image/webp" && buffer.length >= 30) {
    const chunk = buffer.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return { width, height };
    }
    if (chunk === "VP8 " && buffer.length >= 30) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buffer.length >= 25 && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

function validateImageGuardrails(buffer: Buffer): { mimeType: string; width: number; height: number } {
  if (buffer.byteLength > IMAGE_MCP_MAX_BYTES) {
    throw new Error(`Image is too large. Maximum size is ${IMAGE_MCP_MAX_BYTES} bytes.`);
  }
  const mimeType = imageMimeFromBuffer(buffer);
  if (!mimeType) {
    throw new Error("Unsupported image type. Use PNG, JPEG, WebP, or GIF.");
  }
  const dimensions = imageDimensionsFromBuffer(buffer);
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
    throw new Error("Could not read image dimensions.");
  }
  if (dimensions.height > IMAGE_MCP_MAX_HEIGHT) {
    throw new Error(`Image is too tall. Maximum height is ${IMAGE_MCP_MAX_HEIGHT}px.`);
  }
  return { mimeType, ...dimensions };
}

function buildPromptWithAttachments(prompt: string, attachments: ResolvedAttachment[]): string {
  if (attachments.length === 0) return prompt;

  const lines = ["The user attached the following files:"];
  for (const attachment of attachments) {
    const location = attachment.ref.kind === "image"
      ? `attached directly and stored at ${attachment.ref.relativePath}`
      : `stored at ${attachment.ref.relativePath}`;
    lines.push(`- ${attachment.ref.name} (${attachment.ref.kind}, ${location})`);
  }
  lines.push("Use these attachments as part of the request.");
  lines.push("");
  lines.push(prompt);
  return lines.join("\n");
}

function resolveRunAttachments(config: RunConfig): ResolvedAttachment[] {
  const attachments = normalizeAttachmentRefs(config.attachments);
  return attachments.map((ref) => {
    const absolutePath = resolveStoredAttachmentPath(config.workspace, ref.relativePath);
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
      throw new Error(`Attachment not found: ${ref.name}`);
    }
    return { ref, absolutePath };
  });
}

class SkillResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillResolutionError";
  }
}

class AgentResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentResolutionError";
  }
}

function skillIdForPath(skillPath: string): string {
  const normalized = path.resolve(skillPath).split(path.sep).join(path.posix.sep);
  return `skill_${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

function canonicalizeExistingPath(inputPath: string): string | null {
  try {
    return fs.realpathSync(path.resolve(inputPath));
  } catch {
    return null;
  }
}

function parseSkillMetadata(content: string, skillPath: string): { name: string; description: string } {
  let body = content.replace(/\r\n/g, "\n");
  let frontmatterName = "";
  let frontmatterDescription = "";

  if (body.startsWith("---\n")) {
    const endIndex = body.indexOf("\n---", 4);
    if (endIndex >= 0) {
      const frontmatter = body.slice(4, endIndex).split("\n");
      for (const line of frontmatter) {
        const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (!match) continue;
        const key = match[1].toLowerCase();
        const value = match[2].trim().replace(/^['"]|['"]$/g, "");
        if (key === "name") frontmatterName = value;
        if (key === "description") frontmatterDescription = value;
      }
      body = body.slice(endIndex + 4);
    }
  }

  const firstHeading = body
    .split("\n")
    .map((line) => line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/)?.[1]?.trim() || "")
    .find(Boolean) || "";

  const firstParagraph = body
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith("#") && !block.startsWith("```"))[0] || "";

  const fallbackName = path.basename(path.dirname(skillPath)) || path.basename(skillPath);
  return {
    name: frontmatterName || firstHeading || fallbackName,
    description: frontmatterDescription || firstParagraph.replace(/\s+/g, " ").slice(0, 280),
  };
}

function getSkillRoots(workspace: string): Array<{ root: string; source: string; scope: string }> {
  return [
    ...(!desktopMode ? [
    { root: path.join(os.homedir(), ".codex", "skills"), source: "codex", scope: "user" },
    { root: path.join(os.homedir(), ".claude", "skills"), source: "claude", scope: "user" },
    { root: path.join(os.homedir(), ".cursor", "skills-cursor"), source: "cursor", scope: "user" },
    ] : []),
    { root: path.join(workspace, ".codex", "skills"), source: "codex repo", scope: "repo" },
    { root: path.join(workspace, ".claude", "skills"), source: "claude repo", scope: "repo" },
    { root: path.join(workspace, ".cursor", "skills"), source: "cursor repo", scope: "repo" },
  ].filter(root => {
    if (!desktopMode) return true;
    try { assertDesktopFile(workspace, root.root); return true; } catch { return false; }
  });
}

function scanSkillRoot(root: string, source: string, scope: string, seenPaths: Set<string>, seenDirs: Set<string>): SkillListItem[] {
  const canonicalRoot = canonicalizeExistingPath(root);
  if (!canonicalRoot) return [];

  const results: SkillListItem[] = [];
  const visit = (directory: string) => {
    const canonicalDirectory = canonicalizeExistingPath(directory);
    if (!canonicalDirectory || seenDirs.has(canonicalDirectory)) return;
    seenDirs.add(canonicalDirectory);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(entryPath);
        continue;
      }
      if (!entry.isFile() || !/^skill\.md$/i.test(entry.name)) continue;

      const canonicalPath = canonicalizeExistingPath(entryPath);
      if (!canonicalPath || seenPaths.has(canonicalPath)) continue;

      let content = "";
      try {
        content = fs.readFileSync(canonicalPath, "utf8");
      } catch {
        continue;
      }

      const metadata = parseSkillMetadata(content, canonicalPath);
      seenPaths.add(canonicalPath);
      results.push({
        id: skillIdForPath(canonicalPath),
        name: metadata.name,
        description: metadata.description,
        path: canonicalPath,
        source,
        scope,
      });
    }
  };

  visit(canonicalRoot);
  return results;
}

function discoverSkills(workspace: string): SkillListItem[] {
  const seenPaths = new Set<string>();
  const seenDirs = new Set<string>();
  const skills = getSkillRoots(workspace).flatMap((root) => scanSkillRoot(root.root, root.source, root.scope, seenPaths, seenDirs));
  return skills.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function parseSimpleFrontmatter(content: string): { frontmatter: Record<string, string>; body: string } {
  let body = content.replace(/\r\n/g, "\n");
  const frontmatter: Record<string, string> = {};

  if (!body.startsWith("---\n")) {
    return { frontmatter, body };
  }

  const endIndex = body.indexOf("\n---", 4);
  if (endIndex < 0) {
    return { frontmatter, body };
  }

  for (const line of body.slice(4, endIndex).split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    frontmatter[match[1].toLowerCase()] = match[2].trim().replace(/^['"]|['"]$/g, "");
  }

  body = body.slice(endIndex + 4).replace(/^\s+/, "");
  return { frontmatter, body };
}

function fallbackTitleFromMarkdown(body: string, fallback: string): string {
  const heading = body
    .split("\n")
    .map((line) => line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/)?.[1]?.trim() || "")
    .find(Boolean);
  if (heading) return heading.slice(0, 120);

  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine ? firstLine.slice(0, 80) : fallback;
}

function agentIdForPath(agentPath: string): string {
  const normalized = path.resolve(agentPath).split(path.sep).join(path.posix.sep);
  return `agent_${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

function slugForRelativeDir(relativeDir: string): string {
  const normalized = relativeDir.split(path.sep).join(path.posix.sep).replace(/^\.\/?/, "");
  const slug = normalized
    .split("/")
    .filter(Boolean)
    .join("__")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agent";
}

function discoverAgents(): DiscoveredAgent[] {
  const canonicalRoot = canonicalizeExistingPath(AGENTS_DIR);
  if (!canonicalRoot) return [];

  const agents: DiscoveredAgent[] = [];
  const visit = (directory: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    const agentFile = entries.find((entry) => entry.isFile() && /^agent\.md$/i.test(entry.name));
    if (agentFile) {
      const agentPath = path.join(directory, agentFile.name);
      const canonicalPath = canonicalizeExistingPath(agentPath);
      if (!canonicalPath) return;

      try {
        const stat = fs.statSync(canonicalPath);
        const content = fs.readFileSync(canonicalPath, "utf8");
        const parsed = parseSimpleFrontmatter(content);
        const prompt = parsed.body.trim();
        const relativeDir = path.relative(canonicalRoot, path.dirname(canonicalPath));
        const slug = slugForRelativeDir(relativeDir);
        const name = parsed.frontmatter.name || fallbackTitleFromMarkdown(prompt, slug);
        const firstParagraph = prompt
          .split(/\n\s*\n/)
          .map((block) => block.trim())
          .filter((block) => block && !block.startsWith("#") && !block.startsWith("```"))[0] || "";
        agents.push({
          id: agentIdForPath(canonicalPath),
          slug,
          name,
          description: parsed.frontmatter.description || firstParagraph.replace(/\s+/g, " ").slice(0, 280),
          path: canonicalPath,
          promptPreview: prompt.replace(/\s+/g, " ").slice(0, 220),
          updatedAt: stat.mtimeMs,
          prompt,
        });
      } catch {
        return;
      }
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      visit(path.join(directory, entry.name));
    }
  };

  visit(canonicalRoot);
  return agents.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function publicAgents(agents = discoverAgents()): AgentListItem[] {
  return agents.map(({ prompt: _prompt, ...agent }) => agent);
}

function discoverRepoSkillDirectories(): Array<{ slug: string; sourcePath: string }> {
  const canonicalRoot = canonicalizeExistingPath(REPO_SKILLS_DIR);
  if (!canonicalRoot) return [];

  const results: Array<{ slug: string; sourcePath: string }> = [];
  const visit = (directory: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    if (entries.some((entry) => entry.isFile() && /^skill\.md$/i.test(entry.name))) {
      const canonicalPath = canonicalizeExistingPath(directory);
      if (canonicalPath) {
        results.push({
          slug: slugForRelativeDir(path.relative(canonicalRoot, canonicalPath)),
          sourcePath: canonicalPath,
        });
      }
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      visit(path.join(directory, entry.name));
    }
  };

  visit(canonicalRoot);
  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

function readManagedSkillMarker(targetPath: string): boolean {
  for (const markerName of [MANAGED_SKILL_MARKER, LEGACY_MANAGED_SKILL_MARKER]) {
    const markerPath = path.join(targetPath, markerName);
    if (!fs.existsSync(markerPath)) continue;
    try {
      const payload = safeJsonParse<Record<string, unknown>>(fs.readFileSync(markerPath, "utf8"), {});
      if (payload.managedBy === "luma-assistant" || payload.managedBy === "agentic-assistant") return true;
    } catch {
      return false;
    }
  }
  return false;
}

function writeManagedSkillMarker(targetPath: string, sourcePath: string): void {
  fs.writeFileSync(
    path.join(targetPath, MANAGED_SKILL_MARKER),
    JSON.stringify(
      {
        managedBy: "luma-assistant",
        sourcePath,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}

function syncRepoSkillTarget(
  skill: { slug: string; sourcePath: string },
  targetRoot: string,
  targetLabel: string,
  result: SkillSyncResult,
): void {
  const targetPath = path.join(targetRoot, skill.slug);
  const label = `${targetLabel}:${skill.slug}`;
  try {
    if (fs.existsSync(targetPath)) {
      if (!readManagedSkillMarker(targetPath)) {
        result.conflicts.push({
          slug: label,
          sourcePath: skill.sourcePath,
          targetPath,
          reason: `Target exists without ${MANAGED_SKILL_MARKER}`,
        });
        return;
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
      fs.cpSync(skill.sourcePath, targetPath, { recursive: true });
      writeManagedSkillMarker(targetPath, skill.sourcePath);
      result.updated.push(label);
      return;
    }

    fs.mkdirSync(targetRoot, { recursive: true });
    fs.cpSync(skill.sourcePath, targetPath, { recursive: true });
    writeManagedSkillMarker(targetPath, skill.sourcePath);
    result.copied.push(label);
  } catch (error) {
    result.errors.push({
      slug: label,
      sourcePath: skill.sourcePath,
      message: error instanceof Error ? error.message : "Failed to sync skill",
    });
  }
}

function syncRepoSkills(): SkillSyncResult {
  const result: SkillSyncResult = {
    copied: [],
    updated: [],
    conflicts: [],
    errors: [],
  };
  if (desktopMode) return result;
  const targets = [
    { root: path.join(os.homedir(), ".codex", "skills"), label: "codex" },
    { root: path.join(os.homedir(), ".claude", "skills"), label: "claude" },
    { root: path.join(process.env.CURSOR_CONFIG_DIR || path.join(os.homedir(), ".cursor"), "skills"), label: "cursor" },
  ];

  for (const skill of discoverRepoSkillDirectories()) {
    for (const target of targets) {
      syncRepoSkillTarget(skill, target.root, target.label, result);
    }
  }

  return result;
}

function resolveSelectedSkills(workspace: string, selected: unknown, runner: RunRunner = "codex"): ResolvedSkill[] {
  const refs = normalizeSelectedSkillRefs(selected);
  if (!refs.length) return [];
  const native = extensionService.peek(runner, workspace);
  const catalog = native ? [...native.skills, ...native.apps] : discoverSkills(workspace).filter(s => !s.source.startsWith(runner === "claude" ? "codex" : "claude"));
  return refs.map(ref => {
    const item = catalog.find(item => item.id === ref.id && item.path === ref.path);
    if (!item || item.enabled === false || item.callable === false) throw new SkillResolutionError("This skill or app is unavailable in the selected runner and folder. Refresh Extensions and select it again.");
    return { item, content: runner === "cursor" ? fs.readFileSync(item.path, "utf8") : "" };
  });
}

function resolveSelectedAgents(selected: unknown): ResolvedAgent[] {
  const refs = normalizeSelectedAgentRefs(selected);
  if (refs.length === 0) return [];

  const catalogByPath = new Map(discoverAgents().map((agent) => [agent.path, agent]));
  const resolved = new Map<string, ResolvedAgent>();
  for (const ref of refs) {
    const canonicalPath = canonicalizeExistingPath(ref.path);
    if (!canonicalPath) {
      throw new AgentResolutionError(`Selected agent is not readable or no longer exists: ${ref.path}`);
    }

    const expectedId = agentIdForPath(canonicalPath);
    if (ref.id !== expectedId) {
      throw new AgentResolutionError(`Selected agent id does not match path: ${ref.path}`);
    }

    const item = catalogByPath.get(canonicalPath);
    if (!item) {
      throw new AgentResolutionError(`Selected agent is outside the configured agents root: ${ref.path}`);
    }

    if (!item.prompt.trim()) {
      throw new AgentResolutionError(`Selected agent is empty: ${ref.path}`);
    }

    resolved.set(canonicalPath, { item, content: item.prompt });
  }

  return [...resolved.values()].sort((a, b) => a.item.path.localeCompare(b.item.path));
}

function buildSkillBackedPrompt(prompt: string, skills: ResolvedSkill[]): string {
  if (skills.length === 0) return prompt;

  const lines = [
    "Selected skills are active for this turn only.",
    "Apply the following SKILL.md instructions before answering the user request.",
    "",
    "Active skills:",
    ...skills.map((skill, index) => `${index + 1}. ${skill.item.name} (${skill.item.path})`),
    "",
  ];

  for (const skill of skills) {
    lines.push(`--- BEGIN SKILL: ${skill.item.name} ---`);
    lines.push(`Path: ${skill.item.path}`);
    lines.push("");
    lines.push(skill.content.trimEnd());
    lines.push(`--- END SKILL: ${skill.item.name} ---`);
    lines.push("");
  }

  lines.push("Original user request:");
  lines.push(prompt);
  return lines.join("\n");
}

function buildAgentBackedPrompt(prompt: string, agents: ResolvedAgent[]): string {
  if (agents.length === 0) return prompt;

  const lines = [
    "Selected repo agents are active for this turn only.",
    "Apply the following AGENT.md instructions as specialized role/context before answering the user request.",
    "",
    "Active agents:",
    ...agents.map((agent, index) => `${index + 1}. ${agent.item.name} (${agent.item.path})`),
    "",
  ];

  for (const agent of agents) {
    lines.push(`--- BEGIN AGENT: ${agent.item.name} ---`);
    lines.push(`Path: ${agent.item.path}`);
    lines.push("");
    lines.push(agent.content.trimEnd());
    lines.push(`--- END AGENT: ${agent.item.name} ---`);
    lines.push("");
  }

  lines.push("Original user request:");
  lines.push(prompt);
  return lines.join("\n");
}

function normalizeSandboxMode(input: string | undefined): "read-only" | "workspace-write" | "danger-full-access" {
  const value = (input || "").trim();
  if (!value) return "read-only";

  const lower = value.toLowerCase();
  if (lower === "read-only" || lower === "readonly") return "read-only";
  if (lower === "workspace-write" || lower === "workspacewrite") return "workspace-write";
  if (lower === "danger-full-access" || lower === "dangerfullaccess") return "danger-full-access";
  return "read-only";
}

function isTruthy(input: string | undefined): boolean {
  const lower = (input || "").trim().toLowerCase();
  return lower === "1" || lower === "true" || lower === "yes" || lower === "on";
}

function resolveDefaultSandboxMode(): "read-only" | "workspace-write" | "danger-full-access" {
  const explicit = normalizeSandboxMode(process.env.DEFAULT_SANDBOX);
  const legacy = normalizeSandboxMode(process.env.DEFAULT_SANDBOX_TYPE);
  const networkEnabled = isTruthy(process.env.DEFAULT_NETWORK_ACCESS);

  const base = process.env.DEFAULT_SANDBOX ? explicit : (process.env.DEFAULT_SANDBOX_TYPE ? legacy : "read-only");
  if (!networkEnabled) return base;

  // Legacy env compatibility: DEFAULT_NETWORK_ACCESS=true implies unrestricted network runtime.
  return "danger-full-access";
}

function loadNodePty(): NodePtyModule | null {
  try {
    return require("node-pty") as NodePtyModule;
  } catch {
    return null;
  }
}

function commandExists(command: string): boolean {
  return Boolean(resolveCommandPath(command));
}

function resolveCommandPath(command: string): string {
  const result = spawnSync("which", [command], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout.trim()) return "";
  return result.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
}

function resolveClaudeCodeExecutable(configured: string | undefined): string {
  const explicit = (configured || "").trim();
  if (explicit) return explicit;
  return resolveCommandPath("claude");
}

function resolveCursorExecutable(configured: string | undefined): string {
  const explicit = (configured || "").trim();
  if (explicit) return explicit;
  const fromCursor = resolveCommandPath("cursor");
  if (fromCursor) return fromCursor;
  const fromAgent = resolveCommandPath("agent");
  if (fromAgent) return fromAgent;
  const macApp = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";
  if (fs.existsSync(macApp)) return macApp;
  const linuxCursor = path.join(os.homedir(), ".local/bin/cursor");
  if (fs.existsSync(linuxCursor)) return linuxCursor;
  const linuxAgent = path.join(os.homedir(), ".local/bin/agent");
  if (fs.existsSync(linuxAgent)) return linuxAgent;
  return "cursor";
}

/** Standalone Cursor Agent CLI (`agent` / `cursor-agent`) takes flags at top level. */
function isStandaloneCursorAgentCli(executable: string): boolean {
  const base = path.basename(executable).toLowerCase();
  return base === "agent" || base === "cursor-agent" || base.startsWith("cursor-agent");
}

function cursorCliArgs(argsAfterAgent: string[]): string[] {
  const args = argsAfterAgent.includes("--disable-auto-update")
    ? argsAfterAgent
    : ["--disable-auto-update", ...argsAfterAgent];
  const executable = CURSOR_EXECUTABLE || "cursor";
  if (isStandaloneCursorAgentCli(executable)) return args;
  return ["agent", ...args];
}

function cursorCliAvailable(): boolean {
  const executable = CURSOR_EXECUTABLE || "cursor";
  if (executable.includes(path.sep)) {
    try {
      return fs.existsSync(executable) || Boolean(fs.realpathSync(executable));
    } catch {
      return false;
    }
  }
  return commandExists(executable);
}

function claudeCliAvailable(): boolean {
  const executable = CLAUDE_CODE_EXECUTABLE || "claude";
  return executable.includes(path.sep) ? fs.existsSync(executable) : commandExists(executable);
}

function assertDesktopRunnerAvailable(runner: RunRunner): void {
  if (runner === "claude" && !claudeCliAvailable()) {
    throw new Error("Install Claude Code on this Mac and reopen Luma Desktop.");
  }
  if (runner === "cursor" && !cursorCliAvailable()) {
    throw new Error("Install Cursor Agent CLI on this Mac and reopen Luma Desktop.");
  }
}

function mapCursorSandbox(sandbox: RunConfig["sandbox"]): "enabled" | "disabled" {
  return sandbox === "danger-full-access" ? "disabled" : "enabled";
}

function mapCursorEffort(effort: ReasoningEffort): "low" | "medium" | "high" {
  if (effort === "low" || effort === "medium") return effort;
  return "high";
}

/** Current Cursor CLI ids already encode effort, e.g. `gpt-5.6-sol-high-fast`. */
function cursorModelIdIncludesEffort(model: string): boolean {
  const base = model.replace(/\[[^\]]*\]\s*$/, "").trim().toLowerCase();
  return /(?:^|-)(?:none|minimal|low|medium|high|xhigh|extra-high|max)(?:-fast)?$/.test(base);
}

function cursorModelSupportsEffort(model: string, catalog: CursorModelInfo[] = DEFAULT_CURSOR_MODELS): boolean {
  const base = model.replace(/\[[^\]]*\]\s*$/, "").trim().toLowerCase();
  if (cursorModelIdIncludesEffort(base)) return false;
  const known = catalog.find((item) => item.id.toLowerCase() === base);
  if (known) return Boolean(known.supportsEffort);
  if (/^(auto|composer)/i.test(base)) return false;
  return true;
}

/**
 * Pass `--list-models` ids through unchanged. Bracket params such as
 * `model[effort=high]` are only for legacy base ids that are not themselves listed.
 */
function resolveCursorModelArg(model: string, effort: ReasoningEffort, catalog?: CursorModelInfo[]): string {
  const trimmed = model.trim();
  if (!trimmed) return DEFAULT_CURSOR_MODEL;
  if (/\[[^\]]*\]/.test(trimmed)) return trimmed;
  const models = catalog ?? DEFAULT_CURSOR_MODELS;
  const listed = models.some((item) => item.id.toLowerCase() === trimmed.toLowerCase());
  if (listed || cursorModelIdIncludesEffort(trimmed)) return trimmed;
  if (!cursorModelSupportsEffort(trimmed, models)) return trimmed;
  return `${trimmed}[effort=${mapCursorEffort(effort)}]`;
}

function buildCursorEnvironment(sandbox?: RunConfig["sandbox"]): NodeJS.ProcessEnv {
  if (desktopMode) return desktopRunnerEnvironment("cursor", sandbox);
  const env: NodeJS.ProcessEnv = { ...process.env };
  const localBin = path.join(os.homedir(), ".local/bin");
  const pathParts = String(env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  if (!pathParts.includes(localBin)) {
    env.PATH = [localBin, ...pathParts].join(path.delimiter);
  }
  if (CURSOR_API_KEY) {
    env.CURSOR_API_KEY = CURSOR_API_KEY;
    env.CURSOR_AUTH_TOKEN = CURSOR_API_KEY;
  }
  return env;
}

function listCursorModelsFromCli(): CursorModelInfo[] {
  if (!cursorCliAvailable()) return [...DEFAULT_CURSOR_MODELS];
  const args = cursorCliArgs(["--list-models"]);
  const result = spawnSync(CURSOR_EXECUTABLE || "cursor", args, {
    encoding: "utf8",
    env: buildCursorEnvironment(),
    timeout: 20_000,
  });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
  if (result.status !== 0 || !output) return [...DEFAULT_CURSOR_MODELS];
  return parseCursorModelList(output);
}

function parseCursorModelList(output: string): CursorModelInfo[] {
  const models: CursorModelInfo[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^error\b/i.test(trimmed) || /^usage:/i.test(trimmed)) continue;
    // Formats vary: "composer-2.5", "composer-2.5 - Composer 2.5", JSON lines, etc.
    let id = "";
    let displayName: string | undefined;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        id = typeof parsed.id === "string" ? parsed.id : typeof parsed.model === "string" ? parsed.model : "";
        displayName = typeof parsed.displayName === "string"
          ? parsed.displayName
          : typeof parsed.name === "string"
            ? parsed.name
            : undefined;
      } catch {
        continue;
      }
    } else {
      const parts = trimmed.split(/\s+-\s+|\s{2,}/);
      id = (parts[0] || "").replace(/[,:]$/, "").trim();
      displayName = parts.slice(1).join(" - ").trim() || undefined;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      displayName,
      supportsEffort: cursorModelSupportsEffort(id),
    });
  }
  return models.length > 0 ? models : [...DEFAULT_CURSOR_MODELS];
}

let cachedCursorModels: { at: number; models: CursorModelInfo[] } | null = null;
let pendingDesktopCursorModels: Promise<CursorModelInfo[]> | null = null;
function refreshDesktopCursorModels(): Promise<CursorModelInfo[]> {
  if (pendingDesktopCursorModels) return pendingDesktopCursorModels;
  if (!cursorCliAvailable()) return Promise.resolve([...DEFAULT_CURSOR_MODELS]);
  pendingDesktopCursorModels = (async () => {
    try {
      const command = desktopProbeCommand("cursor", CURSOR_EXECUTABLE, cursorCliArgs(["--list-models"]));
      const { stdout } = await promisify(execFile)(command.executable, command.args, {
        cwd: command.cwd, env: buildCursorEnvironment(), timeout: 20_000, maxBuffer: 1024 * 1024,
      });
      const models = parseCursorModelList(stdout);
      cachedCursorModels = { at: Date.now(), models };
      return models;
    } catch {
      return cachedCursorModels?.models || [...DEFAULT_CURSOR_MODELS];
    }
  })().finally(() => { pendingDesktopCursorModels = null; });
  return pendingDesktopCursorModels;
}

function getCursorModels(force = false): CursorModelInfo[] {
  if (desktopMode) return cachedCursorModels?.models || [...DEFAULT_CURSOR_MODELS];
  const now = Date.now();
  if (!force && cachedCursorModels && now - cachedCursorModels.at < 5 * 60_000) {
    return cachedCursorModels.models;
  }
  const models = listCursorModelsFromCli();
  cachedCursorModels = { at: now, models };
  return models;
}

const claudeEffortSupportCache = new Map<string, { supported: boolean; at: number }>();

function claudeCliSupportsEffort(executable: string): boolean {
  const command = executable || "claude";
  const cached = claudeEffortSupportCache.get(command);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.supported;

  const args = ["-p", "--help"];
  const probe = desktopMode ? desktopProbeCommand("claude", command, args) : { executable: command, args, cwd: rootDir };
  const result = spawnSync(probe.executable, probe.args, { cwd: probe.cwd, env: buildClaudeEnvironment(), encoding: "utf8", timeout: 5000 });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const supported = !result.error && output.includes("--effort");
  // A missing executable, permission error, or timeout is not evidence of an old CLI.
  // Retry these failures instead of caching them for the lifetime of the server.
  if (!result.error && result.status === 0) claudeEffortSupportCache.set(command, { supported, at: Date.now() });
  return supported;
}

function buildClaudeEnvironment(sandbox?: RunConfig["sandbox"]): Record<string, string | undefined> {
  if (desktopMode) return desktopRunnerEnvironment("claude", sandbox);
  const env: Record<string, string | undefined> = { ...process.env };

  if (CLAUDE_AUTH_MODE === "oauth") {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.CLAUDE_AGENT_SDK_CLIENT_APP;
    return env;
  }

  env.CLAUDE_AGENT_SDK_CLIENT_APP = process.env.CLAUDE_AGENT_SDK_CLIENT_APP || "luma-assistant";
  return env;
}

const modelCatalogService = new ModelCatalogService({
  cachePath: path.resolve(dataDir, "model-catalog.json"),
  cwd: rootDir,
  codex: {
    executable: CODEX_PATH, defaultModel: DEFAULT_CODEX_MODEL, env: desktopRunnerEnvironment,
    command: desktopMode ? (args) => desktopProbeCommand("codex", CODEX_PATH, args) : undefined,
  },
  claude: {
    executable: CLAUDE_CODE_EXECUTABLE || "claude", defaultModel: DEFAULT_CLAUDE_MODEL, env: buildClaudeEnvironment,
    command: desktopMode ? (args) => desktopProbeCommand("claude", CLAUDE_CODE_EXECUTABLE || "claude", args) : undefined,
  },
});

const extensionService = new ExtensionService({
  host: desktopMode ? "desktop" : "cloud", cacheFile: path.join(dataDir, "extensions.json"),
  profile: runner => runner === "claude" ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude") : process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  command: (runner, workspace, args, write = false) => {
    const executable = runner === "claude" ? CLAUDE_CODE_EXECUTABLE || "claude" : CODEX_PATH;
    const sandbox = write ? "workspace-write" : "read-only";
    return { ...desktopCommand(executable, args, workspace, sandbox, runner), cwd: workspace,
      env: runner === "claude" ? buildClaudeEnvironment(sandbox) : desktopRunnerEnvironment("codex", sandbox) };
  },
});

function getChildPids(pid: number): number[] {
  const result = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout
    .split(/\s+/)
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

function resolveTerminalShell(): string {
  const configured = process.env.TERMINAL_SHELL?.trim();
  const candidates = [
    configured,
    process.platform === "win32" ? "powershell.exe" : "/bin/bash",
    process.platform === "win32" ? "cmd.exe" : "/bin/sh",
    process.platform === "win32" ? "powershell" : "bash",
    process.platform === "win32" ? "cmd" : "sh",
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    if (commandExists(candidate)) return candidate;
  }

  throw new Error(
    "No terminal shell found. Expected /bin/bash or /bin/sh. You can also set TERMINAL_SHELL explicitly in .env.",
  );
}

class RunManager extends EventEmitter {
  private runs = new Map<string, RunRecord>();

  private approvals = new Map<string, ApprovalQueueItem>();

  private activeRuns = new Map<string, ActiveRun>();

  private persistTimer: NodeJS.Timeout | null = null;

  constructor(private codexPath: string) {
    super();
  }

  loadPersisted(runs: RunRecord[], approvals: ApprovalQueueItem[]): void {
    const now = Date.now();
    const staleRunIds = new Set<string>();
    let healedBenignFailures = 0;
    let correctedIncompleteRuns = 0;
    for (const run of runs) {
      const staleActiveRun = run.status === "queued" || run.status === "running";
      if (staleActiveRun) staleRunIds.add(run.id);
      const localCodex = desktopMode && normalizeRunRunner(run.config?.runner) === "codex";
      const recoveredStatus = localCodex
        ? staleActiveRun ? "stopped" : recoverIncompleteCodexRun(run)
        : null;
      if (recoveredStatus && !staleActiveRun) correctedIncompleteRuns += 1;
      const restartMessage = localCodex ? "Luma Desktop restarted before Codex finished the turn."
        : "Server restarted before this run completed. Marked as failed because no live process is attached.";
      if (staleActiveRun) {
        appendRunEventToDisk(run.id, {
          id: `evt_${now}_${Math.random().toString(36).slice(2, 8)}`,
          at: now,
          source: "system",
          text: restartMessage,
        });
      }
      const healedFromSkillsWarning = !staleActiveRun && shouldHealBenignSkillsBudgetFailure(run);
      if (healedFromSkillsWarning) healedBenignFailures += 1;
      this.runs.set(run.id, {
        ...run,
        status: recoveredStatus ?? (staleActiveRun ? "failed" : healedFromSkillsWarning ? "completed" : run.status),
        updatedAt: staleActiveRun ? now : run.updatedAt,
        config: {
          ...run.config,
          runner: normalizeRunRunner(run.config?.runner),
          reasoningEffort: normalizeReasoningEffort(run.config?.reasoningEffort),
          attachments: normalizeAttachmentRefs(run.config?.attachments),
          skills: normalizeSelectedSkillRefs(run.config?.skills),
          agents: normalizeSelectedAgentRefs(run.config?.agents),
        },
        // Events stay on disk; only active runs accumulate a short in-memory window.
        events: [],
        lastError: staleActiveRun
          ? restartMessage
          : recoveredStatus === "stopped" ? codexInterruptedMessage
          : recoveredStatus === "failed" ? "Codex reported a failed turn."
          : healedFromSkillsWarning
            ? null
            : run.lastError,
        sessionId: typeof run.sessionId === "string"
          ? run.sessionId
          : typeof run.threadId === "string"
            ? run.threadId
            : null,
        archivedAt: typeof run.archivedAt === "number" ? run.archivedAt : null,
      });
    }
    for (const item of approvals) {
      if (staleRunIds.has(item.runId)) continue;
      this.approvals.set(item.id, item);
    }
    if (staleRunIds.size > 0 || healedBenignFailures > 0 || correctedIncompleteRuns > 0) this.persistState();
    if (healedBenignFailures > 0) {
      // eslint-disable-next-line no-console
      console.log(`[luma-assistant/server] healed ${healedBenignFailures} runs falsely failed by skills budget warning`);
    }
    this.applyRetentionPolicy();
  }

  /** Archive old finished runs so the in-memory index stays bounded over months of use. */
  applyRetentionPolicy(): { archived: number } {
    if (RUN_RETENTION_DAYS <= 0) return { archived: 0 };
    const cutoff = Date.now() - RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let archived = 0;
    for (const run of this.runs.values()) {
      if (run.archivedAt !== null) continue;
      if (run.status === "queued" || run.status === "running") continue;
      const stamp = run.updatedAt || run.createdAt;
      if (stamp > cutoff) continue;
      this.runs.set(run.id, { ...run, archivedAt: stamp, events: [] });
      archived += 1;
    }
    if (archived > 0) {
      // eslint-disable-next-line no-console
      console.log(`[luma-assistant/server] retention archived ${archived} runs older than ${RUN_RETENTION_DAYS}d`);
      this.persistState();
    }
    return { archived };
  }

  getRuns(includeArchived = true): RunRecord[] {
    return [...this.runs.values()]
      .filter((run) => includeArchived || run.archivedAt === null)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getRun(runId: string): RunRecord | null {
    return this.runs.get(runId) || null;
  }

  getSessionTokenUsage(sessionId: string): TokenUsageSummary | null {
    return aggregateRunTokenUsage(this.getSessionRuns(sessionId).filter((run) => run.archivedAt === null));
  }

  getApprovals(): ApprovalQueueItem[] {
    return [...this.approvals.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  archiveSession(sessionId: string): { archivedRuns: number } | null {
    const sessionRuns = this.getSessionRuns(sessionId);
    if (sessionRuns.length === 0) return null;
    if (this.hasActiveRunInSession(sessionId)) {
      throw new Error("Cannot archive a session with a running task");
    }

    const archivedAt = Date.now();
    for (const run of sessionRuns) {
      this.runs.set(run.id, { ...run, archivedAt, updatedAt: archivedAt });
    }

    this.removeApprovalsForRunIds(new Set(sessionRuns.map((run) => run.id)));
    this.persistState();
    return { archivedRuns: sessionRuns.length };
  }

  deleteSession(sessionId: string): { removedRuns: number; removedApprovals: number } | null {
    const sessionRuns = this.getSessionRuns(sessionId);
    if (sessionRuns.length === 0) return null;

    // Force-stop any live process first so finished-looking Cursor runs (hung on
    // child shells/servers) can still be deleted.
    for (const run of sessionRuns) {
      if (this.activeRuns.has(run.id) || run.status === "running" || run.status === "queued") {
        this.forceStopRun(run.id);
      }
    }

    const runIds = new Set(sessionRuns.map((run) => run.id));
    for (const runId of runIds) {
      this.runs.delete(runId);
      deleteRunEventsFile(runId);
    }

    const removedApprovals = this.removeApprovalsForRunIds(runIds);
    this.persistState();
    return { removedRuns: runIds.size, removedApprovals };
  }

  hasCapacity(): boolean {
    return runCapacity.status(this.activeRuns.size).canStart;
  }

  capacityStatus() { return runCapacity.status(this.activeRuns.size); }

  isSessionActive(sessionId: string): boolean {
    return this.hasActiveRunInSession(sessionId);
  }

  startRun(config: RunConfig): RunRecord {
    if (!this.hasCapacity()) {
      throw new Error(`Agent capacity unavailable: ${runCapacity.status(this.activeRuns.size).reason}`);
    }

    const effectiveConfig = resolveEffectiveRunConfig(config);
    const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const binding = (effectiveConfig.memorySessionId ? projectStore.session(effectiveConfig.memorySessionId) : null) || projectStore.ensureSession(effectiveConfig.sessionId || runId, effectiveConfig.projectId);
    effectiveConfig.projectId = binding.projectId;
    effectiveConfig.memorySessionId = binding.id;
    projectStore.attachAlias(binding.id, runId);
    if (desktopMode && effectiveConfig.sessionId) {
      const previous = this.getSessionRuns(effectiveConfig.sessionId)[0];
      if (previous && assertDesktopWorkspace(previous.config.workspace) !== assertDesktopWorkspace(effectiveConfig.workspace)) {
        throw new Error("This session belongs to a different folder. Start a new session to change folders.");
      }
    }
    const resolvedAttachments = resolveRunAttachments(effectiveConfig);
    const resolvedSkills = resolveSelectedSkills(effectiveConfig.workspace, effectiveConfig.skills, effectiveConfig.runner);
    const resolvedAgents = resolveSelectedAgents(effectiveConfig.agents);
    const imageSessionId = effectiveConfig.sessionId || "";
    const promptWithImageContext = imageSessionId
      ? buildImageRenderContextPrompt(effectiveConfig.prompt, imageSessionId)
      : effectiveConfig.prompt;
    const promptBase = buildPromptWithAttachments(promptWithImageContext, resolvedAttachments);
    const planModeInstructions = effectiveConfig.planMode ? readPlanModeInstructions() : "";
    const promptWithPlan = effectiveConfig.planMode
      ? buildPlanModePrompt(promptBase, planModeInstructions)
      : promptBase;
    const promptWithAgents = buildAgentBackedPrompt(promptWithPlan, resolvedAgents);
    const promptWithSkills = effectiveConfig.runner === "cursor" ? buildSkillBackedPrompt(promptWithAgents, resolvedSkills) : promptWithAgents;
    const projectContext = binding.projectId ? projectStore.context(runId, binding.id, binding.projectId, effectiveConfig.prompt).prompt : "";
    const contextualPrompt = projectContext ? `${projectContext}\n\nCurrent user request:\n${promptWithSkills}` : promptWithSkills;
    const prompt = effectiveConfig.runner === "cursor"
      ? buildCursorRuntimePrompt(contextualPrompt)
      : desktopMode && effectiveConfig.runner === "codex"
        ? `${contextualPrompt}\n\nReuse prior check results while the underlying state is unchanged. If progress is blocked, report what you verified and what is blocking the work.`
        : contextualPrompt;
    const record: RunRecord = {
      id: runId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "queued",
      config: effectiveConfig,
      sessionId: effectiveConfig.sessionId || null,
      threadId: null,
      summary: effectiveConfig.prompt.slice(0, 140),
      events: [],
      lastError: null,
      changedFiles: [],
      archivedAt: null,
      usage: null,
    };

    if (binding.projectId) {
      if (!memoryRuntime.url || !taskRuntime.url) throw new ProjectError("Project services are starting. Retry this message.", 503);
      const writable = !effectiveConfig.planMode && !effectiveConfig.askMode;
      memoryRuntime.issue({ runId, sessionId: binding.id, projectId: binding.projectId, writable });
      taskRuntime.issue({ runId, sessionId: binding.id, projectId: binding.projectId, writable, taskId: effectiveConfig.taskId ?? null, executionId: effectiveConfig.executionId ?? null });
    }
    this.runs.set(runId, record);
    runCapacity.reserveStart();
    try {
    if (effectiveConfig.runner === "claude") {
      this.startClaudeExecution(runId, effectiveConfig, prompt);
      this.persistState();
      return record;
    }

    if (effectiveConfig.runner === "cursor") {
      this.startCursorExecution(runId, effectiveConfig, prompt);
      this.persistState();
      return record;
    }

    const args = ["app-server"];
    if (binding.projectId) args.push(...codexMemoryArgs(memoryRuntime.url), ...codexTasksArgs(taskRuntime.url));
    const command = desktopCommand(this.codexPath, args, effectiveConfig.workspace, effectiveConfig.sandbox);
    const rpc = new NativeRpc({ ...command, cwd: effectiveConfig.workspace, env: scopedRunnerEnvironment(desktopRunnerEnvironment("codex", effectiveConfig.sandbox), { ...memoryRuntime.environment(runId), ...taskRuntime.environment(runId) }) });
    const child = rpc.child;
    this.activeRuns.set(runId, { runner: "codex", process: child, stdoutBuffer: "", stopRequested: false, commands: desktopMode ? new CodexCommandLoop() : undefined });
    this.updateRun(runId, { status: "running" });
    this.emitSse({ kind: "run.started", runId, at: Date.now(), payload: { config: effectiveConfig } });
    const startedRun = this.runs.get(runId);
    if (startedRun) this.emit("run.lifecycle", { kind: "started", run: startedRun, previous: null } as RunLifecycleEvent);
    rpc.onStderr = text => {
      if (isBenignCodexStderr(text)) return;
      const rendered = truncateText(text, STORED_EVENT_TEXT_MAX_CHARS);
      this.appendEvent(runId, { source: "stderr", text: rendered });
      this.emitSse({ kind: "run.stderr", runId, at: Date.now(), payload: { text: rendered } });
    };
    child.on("error", () => { const active = this.activeRuns.get(runId); if (active?.runner === "codex") active.cliError = "Cannot start Codex. Check its executable and permissions."; });
    child.on("close", (code, signal) => { nativeRequests.removeRun(runId); this.finishCodexRun(runId, code, signal); });
    void runCodexApp(rpc, runId, effectiveConfig, prompt, resolvedSkills.map(s => s.item), resolvedAttachments.filter(a => a.ref.kind === "image").map(a => a.absolutePath), parsed => this.handleStdoutLine(runId, JSON.stringify(parsed)), extensionService.peek("codex", effectiveConfig.workspace)?.extraSkillRoots, effectiveConfig.sessionId ? findCodexSessionFileById(effectiveConfig.sessionId) || undefined : undefined).catch(error => {
      this.handleStdoutLine(runId, JSON.stringify({ type: "turn.failed", error: { message: error instanceof Error ? error.message : "Codex could not start the turn." } }));
      rpc.close();
    });

    this.persistState();
    return record;
    } catch (error) {
      memoryRuntime.revokeRun(runId);
      taskRuntime.revokeRun(runId);
      fs.rmSync(path.join(RUNNER_MCP_DIR, `${runId}.json`), { force: true });
      if (!this.activeRuns.has(runId)) this.runs.delete(runId);
      throw error;
    }
  }

  private finishCodexRun(runId: string, code: number | null, signal: NodeJS.Signals | null): void {
    const active = this.activeRuns.get(runId);
    if (active?.runner !== "codex") return;
    const trailing = active.stdoutBuffer.trim();
    if (trailing) this.handleStdoutLine(runId, trailing);
    this.activeRuns.delete(runId);

    const previous = this.runs.get(runId);
    if (!previous) return;
    const status = codexExitStatus({ turn: active.turn, stopRequested: active.stopRequested, code, signal });
    const message = status === "stopped" ? active.stopMessage || codexInterruptedMessage
      : status === "failed" ? active.cliError || "Codex exited before completing the turn." : null;
    if (message) this.appendEvent(runId, { source: "system", text: message });
    this.updateRun(runId, { status, lastError: message });
    this.emitSse({ kind: `run.${status}`, runId, at: Date.now(), payload: { code, signal, message } });
    const run = this.runs.get(runId);
    if (run) this.emit("run.lifecycle", { kind: status, run, previous } as RunLifecycleEvent);
    this.releaseCachedEvents(runId);
    this.persistState();
  }

  private startCursorExecution(runId: string, effectiveConfig: RunConfig, prompt: string): void {
    const executable = CURSOR_EXECUTABLE || "cursor";
    if (!cursorCliAvailable()) {
      const message = `Cursor CLI not found (looked for '${executable}'). Install Cursor CLI or set CURSOR_PATH.`;
      this.updateRun(runId, { status: "failed", lastError: message });
      this.appendEvent(runId, { source: "stderr", text: `${message}\n` });
      this.emitSse({ kind: "run.failed", runId, at: Date.now(), payload: { message } });
      const failedRun = this.runs.get(runId);
      if (failedRun) {
        this.emit("run.lifecycle", { kind: "failed", run: failedRun, previous: failedRun } as RunLifecycleEvent);
      }
      return;
    }

    if (effectiveConfig.projectId) { ensureCursorMemoryConfig(); ensureCursorTasksConfig(); }
    const modelArg = resolveCursorModelArg(effectiveConfig.model, effectiveConfig.reasoningEffort, getCursorModels());
    const argsAfterAgent = [
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--trust",
      "--workspace",
      effectiveConfig.workspace,
      "--model",
      modelArg,
      "--sandbox",
      desktopMode ? "disabled" : mapCursorSandbox(effectiveConfig.sandbox),
    ];

    if (CURSOR_APPROVE_MCPS) argsAfterAgent.push("--approve-mcps");
    if (
      CURSOR_FORCE
      || effectiveConfig.approvalPolicy === "never"
      || effectiveConfig.sandbox === "danger-full-access"
    ) {
      argsAfterAgent.push("--force");
    }
    if (effectiveConfig.planMode) {
      argsAfterAgent.push("--plan");
    } else if (effectiveConfig.askMode) {
      argsAfterAgent.push("--mode", "ask");
    }
    if (CURSOR_WORKTREE) argsAfterAgent.push("--worktree");
    if (effectiveConfig.sessionId) {
      argsAfterAgent.push("--resume", effectiveConfig.sessionId);
    }
    argsAfterAgent.push(prompt);
    const args = cursorCliArgs(argsAfterAgent);
    const command = desktopCommand(executable, args, effectiveConfig.workspace, effectiveConfig.sandbox, "cursor");
    const child = spawn(command.executable, command.args, {
      cwd: effectiveConfig.workspace,
      stdio: ["ignore", "pipe", "pipe"],
      env: scopedRunnerEnvironment(buildCursorEnvironment(effectiveConfig.sandbox), { ...memoryRuntime.environment(runId), ...taskRuntime.environment(runId) }),
    });

    if (!child.stdout || !child.stderr) {
      throw new Error("Failed to initialize Cursor CLI process streams");
    }

    const active: CursorActiveRun = {
      runner: "cursor",
      process: child,
      stdoutBuffer: "",
      stderrBuffer: "",
      stopRequested: false,
      sawResult: false,
      streamText: "",
      streamItemId: `cursor_stream_${runId}_0`,
      streamSegment: 0,
      lastActivityAt: Date.now(),
      lastAssistantAt: 0,
      lastToolStartedAt: 0,
      pendingToolCallIds: new Set(),
      sawAssistantOutput: false,
    };
    this.activeRuns.set(runId, active);
    this.updateRun(runId, { status: "running" });
    this.emitSse({ kind: "run.started", runId, at: Date.now(), payload: { config: effectiveConfig } });
    const startedRun = this.runs.get(runId);
    if (startedRun) {
      this.emit("run.lifecycle", { kind: "started", run: startedRun, previous: null } as RunLifecycleEvent);
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const current = this.activeRuns.get(runId);
      if (!current || current.runner !== "cursor") return;
      current.stdoutBuffer += chunk.toString("utf8");
      let idx = current.stdoutBuffer.indexOf("\n");
      while (idx >= 0) {
        const line = current.stdoutBuffer.slice(0, idx).trim();
        current.stdoutBuffer = current.stdoutBuffer.slice(idx + 1);
        if (line.length > 0) this.handleCursorStdoutLine(runId, line);
        idx = current.stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const current = this.activeRuns.get(runId);
      if (!current || current.runner !== "cursor") return;
      current.stderrBuffer += chunk.toString("utf8");
      let idx = current.stderrBuffer.search(/\r?\n/);
      while (idx >= 0) {
        const line = current.stderrBuffer.slice(0, idx).trim();
        current.stderrBuffer = current.stderrBuffer.slice(
          idx + (current.stderrBuffer[idx] === "\r" && current.stderrBuffer[idx + 1] === "\n" ? 2 : 1),
        );
        if (line.length > 0) {
          const rendered = truncateText(`${line}\n`, STORED_EVENT_TEXT_MAX_CHARS);
          this.appendEvent(runId, { source: "stderr", text: rendered });
          this.emitSse({ kind: "run.stderr", runId, at: Date.now(), payload: { text: rendered } });
        }
        idx = current.stderrBuffer.search(/\r?\n/);
      }
    });

    child.on("error", (error) => {
      const message = error instanceof Error ? error.message : "Failed to start Cursor CLI";
      this.appendEvent(runId, { source: "stderr", text: `${message}\n` });
      this.emitSse({ kind: "run.stderr", runId, at: Date.now(), payload: { text: `${message}\n` } });
      this.updateRun(runId, { status: "failed", lastError: message.slice(0, 600) });
    });

    child.on("exit", (code) => {
      this.finishCursorExecution(runId, code);
    });

    this.persistState();
  }

  private finishCursorExecution(runId: string, code: number | null): void {
    const active = this.activeRuns.get(runId);
    const stopRequested = Boolean(active?.stopRequested);
    if (active?.runner === "cursor") {
      const trailingStdout = active.stdoutBuffer.trim();
      const trailingStderr = active.stderrBuffer.trim();
      if (trailingStdout) this.handleCursorStdoutLine(runId, trailingStdout);
      if (trailingStderr) {
        const rendered = truncateText(`${trailingStderr}\n`, STORED_EVENT_TEXT_MAX_CHARS);
        this.appendEvent(runId, { source: "stderr", text: rendered });
      }
    }
    this.activeRuns.delete(runId);

    const run = this.runs.get(runId);
    if (!run) return;
    // Already finalized by idle auto-complete / force-stop.
    if (run.status === "completed" || run.status === "failed" || run.status === "stopped") {
      this.releaseCachedEvents(runId);
      this.persistState();
      return;
    }

    if (stopRequested) {
      this.updateRun(runId, { status: "stopped" });
      this.emitSse({ kind: "run.stopped", runId, at: Date.now() });
      const stoppedRun = this.runs.get(runId);
      if (stoppedRun) {
        this.emit("run.lifecycle", { kind: "stopped", run: stoppedRun, previous: run } as RunLifecycleEvent);
      }
    } else if (code === 0) {
      this.updateRun(runId, {
        status: "completed",
        ...(run.lastError && isBenignCodexErrorItemText(run.lastError) ? { lastError: null } : {}),
      });
      this.emitSse({ kind: "run.completed", runId, at: Date.now() });
      const completedRun = this.runs.get(runId);
      if (completedRun) {
        this.emit("run.lifecycle", { kind: "completed", run: completedRun, previous: run } as RunLifecycleEvent);
      }
    } else {
      this.updateRun(runId, { status: "failed" });
      this.emitSse({ kind: "run.failed", runId, at: Date.now(), payload: { code } });
      const failedRun = this.runs.get(runId);
      if (failedRun) {
        this.emit("run.lifecycle", { kind: "failed", run: failedRun, previous: run } as RunLifecycleEvent);
      }
    }

    this.releaseCachedEvents(runId);
    this.persistState();
  }

  private handleCursorStdoutLine(runId: string, line: string): void {
    const active = this.activeRuns.get(runId);
    if (active?.runner === "cursor") active.lastActivityAt = Date.now();

    const storedLine = truncateText(line, STORED_EVENT_TEXT_MAX_CHARS);
    this.appendEvent(runId, { source: "stdout", text: storedLine });
    this.emitSse({ kind: "run.stdout", runId, at: Date.now(), payload: { text: storedLine } });

    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    this.handleCursorMessage(runId, message);
  }

  private handleCursorMessage(runId: string, message: Record<string, unknown>): void {
    const type = typeof message.type === "string" ? message.type : "";
    this.trackCursorSessionId(runId, message);

    switch (type) {
      case "system":
        return;
      case "user":
        return;
      case "thinking":
        // Keep the idle timer fresh while the model is thinking between tools.
        return;
      case "assistant":
        this.handleCursorAssistantMessage(runId, message);
        return;
      case "tool_call":
        this.handleCursorToolCallMessage(runId, message);
        return;
      case "result":
        this.handleCursorResultMessage(runId, message);
        return;
      default:
        return;
    }
  }

  private trackCursorSessionId(runId: string, message: Record<string, unknown>): void {
    const sessionId = typeof message.session_id === "string" ? message.session_id.trim() : "";
    if (!sessionId) return;
    const run = this.runs.get(runId);
    if (!run) return;
    // Always adopt Cursor's session id (replaces provisional local_* ids).
    const patch: Partial<RunRecord> = { threadId: sessionId, sessionId };
    this.updateRun(runId, patch);
    this.emitClaudeParsed(runId, { type: "thread.started", thread_id: sessionId });
  }

  private handleCursorAssistantMessage(runId: string, message: Record<string, unknown>): void {
    // Cursor with --stream-partial-output emits:
    // 1) timestamped token deltas (no model_call_id)
    // 2) a model_call_id snapshot of the full segment (duplicate of deltas)
    // 3) sometimes a final assistant row with no timestamp_ms (duplicate again)
    const hasTimestamp = typeof message.timestamp_ms === "number";
    const hasModelCallId = typeof message.model_call_id === "string" && message.model_call_id.length > 0;
    const text = readCursorAssistantText(message);
    if (!text) return;

    const active = this.activeRuns.get(runId);
    if (!active || active.runner !== "cursor") return;

    // Authoritative full segment from the model call — replace streamed tokens.
    if (hasModelCallId) {
      active.streamText = text;
      active.sawAssistantOutput = true;
      active.lastAssistantAt = Date.now();
      this.emitCursorAssistantText(runId, active.streamItemId, text);
      return;
    }

    // Streaming token deltas.
    if (hasTimestamp) {
      active.streamText += text;
      active.sawAssistantOutput = true;
      active.lastAssistantAt = Date.now();
      this.emitCursorAssistantText(runId, active.streamItemId, active.streamText);
      return;
    }

    // Final flush without streaming fields: update the same bubble, do not fork a duplicate.
    if (active.streamText && active.streamText !== text) {
      active.streamText = text;
    } else if (!active.streamText) {
      active.streamText = text;
    }
    active.sawAssistantOutput = true;
    active.lastAssistantAt = Date.now();
    this.emitCursorAssistantText(runId, active.streamItemId, active.streamText || text);
  }

  private emitCursorAssistantText(runId: string, itemId: string, text: string): void {
    if (!text.trim()) return;
    this.updateRun(runId, { summary: text.slice(0, 240) });
    this.emitClaudeParsed(runId, {
      type: "item.completed",
      item: {
        id: itemId,
        type: "agent_message",
        text,
      },
    });
  }

  private beginCursorAssistantSegment(active: CursorActiveRun, runId: string): void {
    active.streamSegment += 1;
    active.streamItemId = `cursor_stream_${runId}_${active.streamSegment}`;
    active.streamText = "";
  }

  private handleCursorToolCallMessage(runId: string, message: Record<string, unknown>): void {
    const active = this.activeRuns.get(runId);
    const subtype = typeof message.subtype === "string" ? message.subtype : "";
    const callId = typeof message.call_id === "string" ? message.call_id : `cursor_tool_${Date.now()}`;
    if (active?.runner === "cursor") {
      active.lastActivityAt = Date.now();
      if (subtype === "started") {
        active.pendingToolCallIds.add(callId);
        active.lastToolStartedAt = Date.now();
      }
      if (subtype === "completed") active.pendingToolCallIds.delete(callId);
      if (active.streamText) {
        // Keep prior assistant text as its own message; start a fresh segment after the tool.
        this.beginCursorAssistantSegment(active, runId);
      }
    }

    const toolCall = isRecord(message.tool_call) ? message.tool_call : {};
    const mapped = mapCursorToolCall(callId, toolCall, subtype === "completed");
    if (!mapped) return;
    this.emitClaudeParsed(runId, {
      type: subtype === "completed" ? "item.completed" : "item.started",
      item: mapped,
    });
    if (mapped.type === "file_change" && Array.isArray(mapped.changes)) {
      const run = this.runs.get(runId);
      if (run) {
        const current = new Set(run.changedFiles);
        for (const change of mapped.changes) {
          const row = change as Record<string, unknown>;
          if (typeof row.path === "string") current.add(row.path);
        }
        this.updateRun(runId, { changedFiles: [...current] });
      }
    }
  }

  private handleCursorResultMessage(runId: string, message: Record<string, unknown>): void {
    const active = this.activeRuns.get(runId);
    if (active?.runner === "cursor") active.sawResult = true;

    const subtype = typeof message.subtype === "string" ? message.subtype : "";
    const isError = subtype !== "success" || message.is_error === true;
    const resultText = typeof message.result === "string" ? message.result : "";
    if (resultText.trim()) this.updateRun(runId, { summary: resultText.slice(0, 240) });

    if (isError) {
      const errorText = resultText || "Cursor agent run failed";
      this.updateRun(runId, { status: "failed", lastError: errorText.slice(0, 600) });
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof message.request_id === "string" ? message.request_id : `cursor_result_error_${Date.now()}`,
          type: "error",
          message: errorText,
        },
      });
    }

    this.emitClaudeParsed(runId, {
      type: "turn.completed",
      usage: null,
    });
  }

  private startClaudeExecution(runId: string, effectiveConfig: RunConfig, prompt: string): void {
    const executable = CLAUDE_CODE_EXECUTABLE || "claude";
    const selected = resolveSelectedSkills(effectiveConfig.workspace, effectiveConfig.skills, "claude").map(s => s.item);
    const commands = selected.filter(s => s.kind === "command").map(s => s.command || `/${s.name}`);
    if (commands.length) prompt = `${commands.join(" ")} ${prompt}`;
    else if (/^\/[a-zA-Z0-9:_-]+/.test(effectiveConfig.prompt.trim()) && !prompt.trimStart().startsWith("/")) prompt = `${effectiveConfig.prompt.trim()}\n\nSession context:\n${prompt.replace(effectiveConfig.prompt, "")}`;
    const apps = selected.filter(s => s.kind === "app");
    if (apps.length) prompt += `\nUse these connected apps for this request: ${apps.map(s => s.name).join(", ")}.`;
    const effort = resolveClaudeCliEffort(effectiveConfig.reasoningEffort);
    const supportsEffort = claudeCliSupportsEffort(executable);
    const env = scopedRunnerEnvironment(buildClaudeEnvironment(effectiveConfig.sandbox), { ...memoryRuntime.environment(runId), ...taskRuntime.environment(runId) });
    const permissionMode = effectiveConfig.planMode ? "dontAsk" : "bypassPermissions";
    const args = [
      "-p", "--input-format", "stream-json", "--permission-prompt-tool", "stdio",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      effectiveConfig.model,
      "--tools",
      "default",
      "--permission-mode",
      permissionMode,
    ];

    if (permissionMode === "bypassPermissions") {
      args.push("--allow-dangerously-skip-permissions");
      // Claude Code refuses bypassPermissions as root unless it believes it is sandboxed.
      if (CLAUDE_BYPASS_AS_ROOT || process.getuid?.() === 0) {
        env.IS_SANDBOX = "1";
      }
    }

    const memoryConfigFile = effectiveConfig.projectId
      ? claudeMemoryConfig(RUNNER_MCP_DIR, runId, memoryRuntime.url, memoryRuntime.environment(runId).LUMA_MEMORY_TOKEN!)
      : undefined;
    if (memoryConfigFile) args.push("--mcp-config", memoryConfigFile);
    const tasksConfigFile = effectiveConfig.projectId
      ? claudeTasksConfig(RUNNER_MCP_DIR, runId, taskRuntime.url, taskRuntime.environment(runId).LUMA_TASKS_TOKEN!)
      : undefined;
    if (tasksConfigFile) args.push("--mcp-config", tasksConfigFile);
    if (supportsEffort) {
      args.push("--effort", effort);
    } else {
      env.CLAUDE_CODE_EFFORT_LEVEL = effort;
    }

    if (effectiveConfig.planMode) {
      args.push("--allowedTools", [...CLAUDE_PLAN_ALLOWED_TOOLS, ...(effectiveConfig.projectId ? ["mcp__luma-memory__memory_search", "mcp__luma-memory__memory_get", "mcp__luma-memory__memory_history", ...taskReadOnlyTools.map(name => `mcp__luma-tasks__${name}`)] : [])].join(","));
      args.push("--disallowedTools", CLAUDE_PLAN_DISALLOWED_TOOLS.join(","));
    }

    if (effectiveConfig.sessionId) args.push("--resume", effectiveConfig.sessionId);
    if (desktopMode) args.push("--settings", '{"sandbox":{"enabled":false}}');
    const command = desktopCommand(executable, args, effectiveConfig.workspace, effectiveConfig.sandbox, "claude", memoryConfigFile);
    const child = spawn(command.executable, command.args, {
      cwd: effectiveConfig.workspace,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });

    if (!child.stdout || !child.stderr) {
      throw new Error("Failed to initialize Claude CLI process streams");
    }

    const active: ClaudeActiveRun = {
      runner: "claude", initialPrompt: prompt,
      process: child,
      stdoutBuffer: "",
      stderrBuffer: "",
      toolUses: new Map(),
      stopRequested: false,
    };
    this.activeRuns.set(runId, active);
    this.updateRun(runId, { status: "running" });
    this.emitSse({ kind: "run.started", runId, at: Date.now(), payload: { config: effectiveConfig } });
    const startedRun = this.runs.get(runId);
    if (startedRun) {
      this.emit("run.lifecycle", { kind: "started", run: startedRun, previous: null } as RunLifecycleEvent);
    }

    if (!supportsEffort) {
      const warning = `Claude CLI did not accept --effort during capability detection; using CLAUDE_CODE_EFFORT_LEVEL=${effort}. Upgrade Claude Code if effort is not applied.`;
      this.appendEvent(runId, { source: "stderr", text: `${warning}\n` });
      this.emitSse({ kind: "run.stderr", runId, at: Date.now(), payload: { text: `${warning}\n` } });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const active = this.activeRuns.get(runId);
      if (!active || active.runner !== "claude") return;
      active.stdoutBuffer += chunk.toString("utf8");
      let idx = active.stdoutBuffer.indexOf("\n");
      while (idx >= 0) {
        const line = active.stdoutBuffer.slice(0, idx).trim();
        active.stdoutBuffer = active.stdoutBuffer.slice(idx + 1);
        if (line.length > 0) this.handleClaudeStdoutLine(runId, line);
        idx = active.stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const active = this.activeRuns.get(runId);
      if (!active || active.runner !== "claude") return;
      active.stderrBuffer += chunk.toString("utf8");
      let idx = active.stderrBuffer.search(/\r?\n/);
      while (idx >= 0) {
        const line = active.stderrBuffer.slice(0, idx).trim();
        active.stderrBuffer = active.stderrBuffer.slice(idx + (active.stderrBuffer[idx] === "\r" && active.stderrBuffer[idx + 1] === "\n" ? 2 : 1));
        if (line.length > 0) this.handleClaudeStderrLine(runId, line);
        idx = active.stderrBuffer.search(/\r?\n/);
      }
    });

    child.on("error", (error) => {
      const message = error instanceof Error ? error.message : "Failed to start Claude CLI";
      this.appendEvent(runId, { source: "stderr", text: `${message}\n` });
      this.emitSse({ kind: "run.stderr", runId, at: Date.now(), payload: { text: `${message}\n` } });
      this.updateRun(runId, { status: "failed", lastError: message.slice(0, 600) });
    });

    child.stdin?.on("error", () => {});
    active.initTimer = setTimeout(() => {
      this.updateRun(runId, { status: "failed", lastError: "Claude initialization timed out. Check its login and configuration." });
      child.kill("SIGTERM");
    }, 30_000);
    child.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: "luma_run_init", request: { subtype: "initialize", hooks: {} } })}\n`);
    child.on("close", (code) => {
      this.finishClaudeExecution(runId, code);
    });

    this.persistState();
  }

  private finishClaudeExecution(runId: string, code: number | null): void {
    const active = this.activeRuns.get(runId);
    const stopRequested = Boolean(active?.stopRequested);
    if (active?.runner === "claude") {
      clearTimeout(active.initTimer); nativeRequests.removeRun(runId);
      const trailingStdout = active.stdoutBuffer.trim();
      const trailingStderr = active.stderrBuffer.trim();
      if (trailingStdout) this.handleClaudeStdoutLine(runId, trailingStdout);
      if (trailingStderr) this.handleClaudeStderrLine(runId, trailingStderr);
    }
    this.activeRuns.delete(runId);

    const run = this.runs.get(runId);
    if (!run) return;

    if (stopRequested) {
      this.updateRun(runId, { status: "stopped" });
      this.emitSse({ kind: "run.stopped", runId, at: Date.now() });
      const stoppedRun = this.runs.get(runId);
      if (stoppedRun) {
        this.emit("run.lifecycle", { kind: "stopped", run: stoppedRun, previous: run } as RunLifecycleEvent);
      }
    } else if (code === 0 && run.status !== "stopped" && run.status !== "failed") {
      this.updateRun(runId, {
        status: "completed",
        ...(run.lastError && isBenignCodexErrorItemText(run.lastError) ? { lastError: null } : {}),
      });
      this.emitSse({ kind: "run.completed", runId, at: Date.now() });
      const completedRun = this.runs.get(runId);
      if (completedRun) {
        this.emit("run.lifecycle", { kind: "completed", run: completedRun, previous: run } as RunLifecycleEvent);
      }
    } else if (run.status !== "stopped") {
      this.updateRun(runId, { status: "failed" });
      this.emitSse({ kind: "run.failed", runId, at: Date.now(), payload: { code } });
      const failedRun = this.runs.get(runId);
      if (failedRun) {
        this.emit("run.lifecycle", { kind: "failed", run: failedRun, previous: run } as RunLifecycleEvent);
      }
    }

    this.releaseCachedEvents(runId);
    this.persistState();
  }

  private handleClaudeStdoutLine(runId: string, line: string): void {
    let message: Record<string, any>;
    try { message = JSON.parse(line); } catch { return; }
    const active = this.activeRuns.get(runId);
    if (active?.runner !== "claude") return;
    const send = (value: unknown) => active.process.stdin?.write(`${JSON.stringify(value)}\n`);
    if (message.type === "control_response") {
      if (message.response?.request_id === "luma_run_init") {
        clearTimeout(active.initTimer);
        if (message.response.subtype !== "success") { this.updateRun(runId, { status: "failed", lastError: "Claude rejected initialization." }); active.process.kill("SIGTERM"); return; }
        if (active.initialPrompt !== undefined) {
          send({ type: "user", message: { role: "user", content: active.initialPrompt }, session_id: "", parent_tool_use_id: null });
          delete active.initialPrompt;
        }
      }
      return;
    }
    if (message.type === "control_request") { handleClaudeControl(runId, message, send); return; }
    const storedLine = sanitizeStoredStdoutLine(line);
    this.appendEvent(runId, { source: "stdout", text: storedLine });
    this.emitSse({ kind: "run.stdout", runId, at: Date.now(), payload: { text: storedLine } });
    this.handleClaudeMessage(runId, message);
    if (message.type === "result") { active.process.stdin?.end(); nativeRequests.removeRun(runId); }
  }

  private handleClaudeStderrLine(runId: string, line: string): void {
    const rendered = truncateText(`${line}\n`, STORED_EVENT_TEXT_MAX_CHARS);
    this.appendEvent(runId, { source: "stderr", text: rendered });
    this.emitSse({ kind: "run.stderr", runId, at: Date.now(), payload: { text: rendered } });
    const currentRun = this.runs.get(runId);
    if (currentRun) {
      this.emit("run.stderrLine", { runId, run: currentRun, text: rendered } as RunStderrEvent);
    }
    this.checkApprovalSignal(runId, line, null);
  }

  private handleClaudeMessage(runId: string, message: Record<string, unknown>): void {
    const type = typeof message.type === "string" ? message.type : "";

    this.trackClaudeSessionId(runId, message);

    switch (type) {
      case "assistant":
        this.handleClaudeAssistantMessage(runId, message);
        return;
      case "result":
        this.handleClaudeResultMessage(runId, message);
        return;
      case "user":
        this.handleClaudeUserMessage(runId, message);
        return;
      case "system":
        this.handleClaudeSystemMessage(runId, message);
        return;
      case "auth_status":
        this.handleClaudeAuthStatusMessage(runId, message as unknown as Record<string, unknown>);
        return;
      case "prompt_suggestion":
      case "rate_limit_event":
      case "stream_event":
        return;
      default:
        return;
    }
  }

  private trackClaudeSessionId(runId: string, message: Record<string, unknown>): void {
    const record = message as unknown as Record<string, unknown>;
    const sessionId = typeof record.session_id === "string" ? record.session_id : "";
    if (sessionId) {
      const run = this.runs.get(runId);
      if (run) {
        const patch: Partial<RunRecord> = { threadId: sessionId };
        if (!run.sessionId) patch.sessionId = sessionId;
        this.updateRun(runId, patch);
        this.emitClaudeParsed(runId, { type: "thread.started", thread_id: sessionId });
      }
    }
  }

  private handleClaudeAssistantMessage(runId: string, message: Record<string, unknown>): void {
    const text = readClaudeAssistantText(message);
    const thinking = readClaudeAssistantThinking(message);
    const toolUses = readClaudeToolUses(message as unknown as Record<string, unknown>);
    for (const toolUse of toolUses) {
      const info = classifyClaudeToolUse(toolUse);
      const active = this.activeRuns.get(runId);
      if (active?.runner === "claude") active.toolUses.set(toolUse.id, info);
      this.emitClaudeParsed(runId, {
        type: "item.started",
        item: buildClaudeToolItem(toolUse.id, info, toolUse.input, ""),
      });
    }
    if (typeof message.error === "string" && message.error) {
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof message.uuid === "string" ? message.uuid : `claude_assistant_error_${Date.now()}`,
          type: "error",
          message: `Claude assistant error: ${message.error}`,
        },
      });
    }
    if (thinking.trim()) {
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof message.uuid === "string" ? `${message.uuid}_thinking` : `claude_thinking_${Date.now()}`,
          type: "reasoning",
          text: thinking,
        },
      });
    }
    if (text.trim()) {
      this.updateRun(runId, { summary: text.slice(0, 240) });
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof message.uuid === "string" ? message.uuid : `claude_assistant_${Date.now()}`,
          type: "agent_message",
          text,
        },
      });
    }
  }

  private handleClaudeResultMessage(runId: string, message: Record<string, unknown>): void {
    const record = message as unknown as Record<string, unknown>;
    const usage = readClaudeResultUsage(record);
    const resultText = typeof record.result === "string" ? record.result : "";
    const errors = Array.isArray(record.errors) ? record.errors.filter((item): item is string => typeof item === "string") : [];
    const permissionDenials = Array.isArray(message.permission_denials) ? message.permission_denials.filter(isClaudePermissionDenial) : [];
    const subtype = typeof message.subtype === "string" ? message.subtype : "";
    const isError = subtype !== "success" || message.is_error === true;
    if (usage) this.updateRun(runId, { usage });
    if (resultText.trim()) this.updateRun(runId, { summary: resultText.slice(0, 240) });
    for (const denial of permissionDenials) {
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: denial.tool_use_id || `claude_permission_${Date.now()}`,
          type: "error",
          message: readClaudePermissionDenialText(denial),
        },
      });
    }
    if (isError) {
      const messageText = errors.join("\n") || resultText || "Claude Code run failed";
      this.updateRun(runId, { status: "failed", lastError: messageText.slice(0, 600) });
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof message.uuid === "string" ? message.uuid : `claude_result_error_${Date.now()}`,
          type: "error",
          message: messageText,
        },
      });
    }
    this.emitClaudeParsed(runId, {
      type: "turn.completed",
      usage: {
        input_tokens: usage?.inputTokens,
        output_tokens: usage?.outputTokens,
        cached_input_tokens: usage?.cachedInputTokens,
      },
    });
  }

  private handleClaudeUserMessage(runId: string, message: Record<string, unknown>): void {
    const toolResults = readClaudeToolResults(message);
    for (const result of toolResults) {
      const active = this.activeRuns.get(runId);
      const info = active?.runner === "claude" ? active.toolUses.get(result.toolUseId) : null;
      if (!info) continue;
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: buildClaudeToolItem(result.toolUseId, info, undefined, result.content, result.isError, true),
      });
    }

    if (message.isReplay !== true) return;
    const text = readClaudeUserMessageText(message);
    if (text.trim()) {
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof message.uuid === "string" ? message.uuid : `claude_user_replay_${Date.now()}`,
          type: "agent_message",
          text: `Replayed user message:\n${text}`,
        },
      });
    }
  }

  private handleClaudeSystemMessage(runId: string, message: Record<string, unknown>): void {
    const record = message as unknown as Record<string, unknown>;
    const subtype = typeof record.subtype === "string" ? record.subtype : "";
    if (subtype === "init") return;

    if (subtype === "permission_denied") {
      const text = readClaudeSystemText(record) || "Claude denied a tool permission request.";
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof record.uuid === "string" ? record.uuid : `claude_permission_denied_${Date.now()}`,
          type: "error",
          message: text,
        },
      });
      return;
    }

    const text = readClaudeSystemText(record);
    if (text) {
      this.emitClaudeParsed(runId, {
        type: "item.completed",
        item: {
          id: typeof record.uuid === "string" ? record.uuid : `claude_system_${Date.now()}`,
          type: "agent_message",
          text,
        },
      });
    }
  }

  private handleClaudeAuthStatusMessage(runId: string, message: Record<string, unknown>): void {
    const output = Array.isArray(message.output) ? message.output.filter((item): item is string => typeof item === "string") : [];
    const error = typeof message.error === "string" ? message.error : "";
    const text = error || output.join("\n");
    if (!text.trim()) return;
    this.emitClaudeParsed(runId, {
      type: "item.completed",
      item: {
        id: typeof message.uuid === "string" ? message.uuid : `claude_auth_${Date.now()}`,
        type: error ? "error" : "agent_message",
        ...(error ? { message: text } : { text }),
      },
    });
  }

  private emitClaudeParsed(runId: string, parsed: Record<string, unknown>): void {
    const type = typeof parsed.type === "string" ? parsed.type : "";
    if (type.startsWith("item.")) {
      const item = parsed.item as Record<string, unknown> | undefined;
      this.emitSse({ kind: "run.item", runId, at: Date.now(), payload: { type, item } });
    }

    const run = this.runs.get(runId);
    if (run) {
      this.emit("run.parsed", { runId, run, parsed } as RunParsedEvent);
    }
  }

  stopRun(runId: string, reason?: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active) {
      const run = this.runs.get(runId);
      if (run && (run.status === "running" || run.status === "queued")) {
        this.forceStopRun(runId, reason);
        return true;
      }
      return false;
    }

    if (active.stopRequested) return true;
    active.stopRequested = true;
    nativeRequests.removeRun(runId);
    if (active.runner === "codex") active.stopMessage = reason;
    this.killActiveRunProcess(active);

    setTimeout(() => {
      const running = this.activeRuns.get(runId);
      if (!running) return;
      this.killActiveRunProcess(running, "SIGTERM");
      setTimeout(() => {
        const stillRunning = this.activeRuns.get(runId);
        if (!stillRunning) return;
        this.killActiveRunProcess(stillRunning, "SIGKILL");
      }, 2500);
    }, 2500);

    return true;
  }

  /** Immediately stop a run and mark it stopped (used by session delete / stuck Cursor). */
  forceStopRun(runId: string, reason?: string): void {
    nativeRequests.removeRun(runId);
    const active = this.activeRuns.get(runId);
    if (active) {
      active.stopRequested = true;
      this.killActiveRunProcess(active, "SIGKILL");
      this.activeRuns.delete(runId);
    }

    const run = this.runs.get(runId);
    if (!run) return;
    if (run.status !== "running" && run.status !== "queued") return;

    const previous = run;
    if (reason) this.appendEvent(runId, { source: "system", text: reason });
    this.updateRun(runId, { status: "stopped", ...(reason ? { lastError: reason } : {}) });
    this.emitSse({ kind: "run.stopped", runId, at: Date.now(), payload: { message: reason } });
    const stoppedRun = this.runs.get(runId);
    if (stoppedRun) {
      this.emit("run.lifecycle", { kind: "stopped", run: stoppedRun, previous } as RunLifecycleEvent);
    }
    this.releaseCachedEvents(runId);
  }

  /**
   * Cursor CLI often keeps the process alive after the final assistant reply
   * (e.g. a child web server). Prefer Cursor's `result` event; idle-complete only
   * when the turn looks settled (assistant output after the last tool) or when
   * the run is stuck with no activity for the longer stuck timeout.
   */
  sweepIdleCursorRuns(now = Date.now()): number {
    let completed = 0;
    for (const [runId, active] of this.activeRuns.entries()) {
      if (active.runner !== "cursor") continue;
      if (active.stopRequested || active.sawResult) continue;
      if (!active.sawAssistantOutput) continue;
      if (active.pendingToolCallIds.size > 0) continue;
      const idleFor = now - active.lastActivityAt;
      const turnSettled = active.lastAssistantAt > 0 && active.lastAssistantAt >= active.lastToolStartedAt;
      if (turnSettled) {
        if (idleFor < CURSOR_IDLE_COMPLETE_MS) continue;
      } else if (idleFor < CURSOR_STUCK_COMPLETE_MS) {
        // Mid-work silence after tools (report build, GCP, etc.) — do not cut early.
        continue;
      }
      this.forceCompleteCursorRun(runId);
      completed += 1;
    }
    return completed;
  }

  forceCompleteCursorRun(runId: string): void {
    const active = this.activeRuns.get(runId);
    if (active?.runner === "cursor") {
      // Detach tracking first so the exit handler does not mark failed.
      // Kill only the agent CLI — leave child servers (pm2/node apps) running.
      this.activeRuns.delete(runId);
      this.killActiveRunProcess(active, "SIGTERM", { descendants: false });
      setTimeout(() => {
        try {
          if (!active.process.killed) this.killActiveRunProcess(active, "SIGKILL", { descendants: false });
        } catch {
          // ignore
        }
      }, 2000);
    }

    const run = this.runs.get(runId);
    if (!run) return;
    if (run.status !== "running" && run.status !== "queued") return;

    const previous = run;
    this.updateRun(runId, { status: "completed" });
    this.emitClaudeParsed(runId, { type: "turn.completed", usage: null });
    this.emitSse({ kind: "run.completed", runId, at: Date.now() });
    const completedRun = this.runs.get(runId);
    if (completedRun) {
      this.emit("run.lifecycle", { kind: "completed", run: completedRun, previous } as RunLifecycleEvent);
    }
    this.releaseCachedEvents(runId);
    this.persistState();
  }

  private killActiveRunProcess(
    active: ActiveRun,
    signal: NodeJS.Signals = "SIGINT",
    options: { descendants?: boolean } = {},
  ): void {
    const killDescendants = options.descendants !== false;
    const child = active.process;
    const pid = child.pid;
    if (!pid) {
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
      return;
    }

    if (killDescendants) {
      // Explicit stop/delete: tear down the agent and its child shells/servers.
      this.signalProcessTree(pid, signal);
    }
    try {
      child.kill(signal);
    } catch {
      // ignore
    }
  }

  private signalProcessTree(rootPid: number, signal: NodeJS.Signals): void {
    const children = getChildPids(rootPid);
    for (const childPid of children) {
      this.signalProcessTree(childPid, signal);
      try {
        process.kill(childPid, signal);
      } catch {
        // already gone
      }
    }
  }

  acceptApproval(id: string): ApprovalQueueItem | null {
    const item = this.approvals.get(id);
    if (!item) return null;
    item.status = "accepted";
    this.approvals.set(id, item);
    this.persistState();
    return item;
  }

  private handleStdoutLine(runId: string, line: string): void {
    const storedLine = sanitizeStoredStdoutLine(line);
    this.appendEvent(runId, { source: "stdout", text: storedLine });
    this.emitSse({ kind: "run.stdout", runId, at: Date.now(), payload: { text: storedLine } });

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const run = this.runs.get(runId);
    if (!run) return;

    const type = typeof parsed.type === "string" ? parsed.type : "";
    const running = this.activeRuns.get(runId);
    const active = running?.runner === "codex" ? running : null;
    if (active) {
      if (type === "turn.completed") active.turn = "completed";
      if (type === "turn.interrupted" || type === "turn.cancelled") active.turn = "interrupted";
      if (type === "turn.failed") {
        active.turn = "failed";
        const error = isRecord(parsed.error) ? parsed.error.message : parsed.message;
        if (typeof error === "string" && error.trim()) active.cliError = truncateText(error, 600);
      }
      if (type === "error" && typeof parsed.message === "string" && !/^Reconnecting\b/i.test(parsed.message)) {
        active.cliError = truncateText(parsed.message, 600);
      }
    }
    if (type === "thread.started" && typeof parsed.thread_id === "string") {
      const patch: Partial<RunRecord> = { threadId: parsed.thread_id };
      if (!run.sessionId) {
        patch.sessionId = parsed.thread_id;
      }
      this.updateRun(runId, patch);
    }

    if (type === "turn.completed" || type === "turn.usage") {
      const usage = parsed.usage as Record<string, unknown> | undefined;
      if (usage) this.updateRun(runId, {
        usage: usage
          ? {
              inputTokens: toOptionalNumber(usage.input_tokens),
              outputTokens: toOptionalNumber(usage.output_tokens),
              cachedInputTokens: toOptionalNumber(usage.cached_input_tokens),
            }
          : null,
      });
    }

    if (type.startsWith("item.")) {
      const item = parsed.item as Record<string, unknown> | undefined;
      const itemType = typeof item?.type === "string" ? item.type : "unknown";
      this.emitSse({ kind: "run.item", runId, at: Date.now(), payload: { type, item } });

      if (itemType === "agent_message") {
        const text = typeof item?.text === "string" ? item.text : "";
        if (text) this.updateRun(runId, { summary: text.slice(0, 240) });
      }

      if (itemType === "file_change") {
        const changes = Array.isArray(item?.changes) ? item.changes : [];
        if (type === "item.completed" && changes.length && item?.status !== "failed") active?.commands?.reset();
        const current = new Set(run.changedFiles);
        for (const change of changes) {
          const row = change as Record<string, unknown>;
          if (typeof row.path === "string") current.add(row.path);
        }
        this.updateRun(runId, { changedFiles: [...current] });
      }

      if (itemType === "command_execution") {
        const output = typeof item?.aggregated_output === "string" ? item.aggregated_output : "";
        const status = typeof item?.status === "string" ? item.status : "";
        if (status === "failed" && output) {
          this.checkApprovalSignal(runId, output, item || null);
        }
        if (item && type === "item.completed" && active && !active.turn && !active.stopRequested && active.commands?.record(item)) {
          this.stopRun(runId, codexLoopStopMessage);
        }
      }

      if (itemType === "error") {
        const message = typeof item?.message === "string" ? item.message : "Unknown error";
        if (active && type === "item.completed" && !isBenignCodexErrorItemText(message)) {
          active.cliError = truncateText(message, 600);
          this.checkApprovalSignal(runId, message, item || null);
        }
      }
    }

    const currentRun = this.runs.get(runId);
    if (currentRun) {
      this.emit("run.parsed", { runId, run: currentRun, parsed } as RunParsedEvent);
    }
  }

  private checkApprovalSignal(runId: string, text: string, item: Record<string, unknown> | null): void {
    // Approvals UI was removed; full-access defaults mean we no longer queue escalations.
    void runId;
    void text;
    void item;
  }

  private appendEvent(runId: string, partial: Pick<RunEventEntry, "source" | "text">): void {
    const run = this.runs.get(runId);
    if (!run) return;

    const event: RunEventEntry = { id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, at: Date.now(), ...partial };
    const events = [...run.events, event];
    const capped = boundedEvents(events, RUN_EVENTS_MEMORY_CAP);
    this.updateRun(runId, { events: capped });
    appendRunEventToDisk(runId, event);
  }

  /** Drop in-memory event buffers after a run finishes; full history remains on disk. */
  private releaseCachedEvents(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.events.length === 0) return;
    this.runs.set(runId, { ...run, events: [] });
  }

  private updateRun(runId: string, patch: Partial<RunRecord>): void {
    const run = this.runs.get(runId);
    if (!run) return;
    const next = { ...run, ...patch, updatedAt: Date.now() };
    this.runs.set(runId, next);
    this.emit("run.lifecycle", { kind: "updated", run: next, previous: run } as RunLifecycleEvent);
    this.persistState();
  }

  private emitSse(evt: SseEvent): void {
    this.emit("sse", evt);
  }

  private getSessionRuns(sessionId: string): RunRecord[] {
    return [...this.runs.values()].filter((run) => runSessionId(run) === sessionId);
  }

  private hasActiveRunInSession(sessionId: string): boolean {
    return this.getSessionRuns(sessionId).some((run) => this.activeRuns.has(run.id));
  }

  private removeApprovalsForRunIds(runIds: Set<string>): number {
    let removed = 0;
    for (const [approvalId, approval] of this.approvals.entries()) {
      if (!runIds.has(approval.runId)) continue;
      this.approvals.delete(approvalId);
      removed += 1;
    }
    return removed;
  }

  private persistState(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
    }

    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      persistRuns(this.getRuns(true), this.getApprovals());
    }, RUNS_PERSIST_DEBOUNCE_MS);
  }

  flushPersistedStateSync(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    persistRuns(this.getRuns(true), this.getApprovals());
  }
}

function tehranDateParts(timestamp: number): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TEHRAN_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp));
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second"),
  };
}

function tehranLocalToTimestamp(year: number, month: number, day: number, hour: number, minute: number): number {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let index = 0; index < 3; index += 1) {
    const actual = tehranDateParts(guess);
    const actualLocal = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second, 0);
    const desiredLocal = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diff = actualLocal - desiredLocal;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

function addLocalDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const next = new Date(Date.UTC(year, month - 1, day + days, 0, 0, 0, 0));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

function nextTehranDailyRun(time: AgentScheduleTime, afterTimestamp = Date.now()): number {
  const parts = tehranDateParts(afterTimestamp);
  let candidate = tehranLocalToTimestamp(parts.year, parts.month, parts.day, time.hour, time.minute);
  if (candidate <= afterTimestamp) {
    const nextDay = addLocalDays(parts.year, parts.month, parts.day, 1);
    candidate = tehranLocalToTimestamp(nextDay.year, nextDay.month, nextDay.day, time.hour, time.minute);
  }
  return candidate;
}

function loadPersistedAgentSchedules(): PersistedAgentScheduleState {
  if (!fs.existsSync(AGENT_SCHEDULES_PATH)) {
    return { schedules: [], executions: [] };
  }
  const payload = safeJsonParse<PersistedAgentScheduleState>(fs.readFileSync(AGENT_SCHEDULES_PATH, "utf8"), {
    schedules: [],
    executions: [],
  });
  return {
    schedules: Array.isArray(payload.schedules) ? payload.schedules : [],
    executions: Array.isArray(payload.executions) ? payload.executions : [],
  };
}

class AgentScheduleManager {
  private schedules = new Map<string, AgentSchedule>();

  private executions = new Map<string, AgentScheduleExecution>();

  private executionByRunId = new Map<string, string>();

  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly runManager: RunManager,
    private readonly startScheduledRun: (
      schedule: AgentSchedule,
      prompt: string,
      execution: AgentScheduleExecution,
    ) => { run: RunRecord; sessionId: string },
  ) {}

  load(): void {
    const persisted = loadPersistedAgentSchedules();
    const now = Date.now();
    for (const schedule of persisted.schedules) {
      const normalized = this.normalizeSchedule(schedule, now);
      this.schedules.set(normalized.id, normalized);
    }
    for (const execution of persisted.executions) {
      const staleRunning = execution.status === "running" || execution.status === "queued";
      this.executions.set(execution.id, {
        ...execution,
        status: staleRunning ? "failed" : execution.status,
        startedAt: typeof execution.startedAt === "number" ? execution.startedAt : null,
        completedAt: staleRunning ? now : (typeof execution.completedAt === "number" ? execution.completedAt : null),
        sessionId: typeof execution.sessionId === "string" ? execution.sessionId : null,
        runId: typeof execution.runId === "string" ? execution.runId : null,
        error: staleRunning
          ? "Server restarted before this scheduled execution completed."
          : (typeof execution.error === "string" ? execution.error : null),
      });
      if (execution.runId) this.executionByRunId.set(execution.runId, execution.id);
    }
    this.persist();
    this.scheduleTimer();
  }

  list(): Pick<AgentScheduleListResponse, "schedules" | "upcoming" | "executions"> {
    const schedules = [...this.schedules.values()].sort((a, b) => a.createdAt - b.createdAt);
    const upcoming = schedules
      .filter((schedule) => schedule.status === "active" && schedule.nextRunAt !== null)
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));
    const executions = [...this.executions.values()]
      .sort((a, b) => Math.max(b.startedAt || 0, b.scheduledFor) - Math.max(a.startedAt || 0, a.scheduledFor))
      .slice(0, 80);
    return { schedules, upcoming, executions };
  }

  getScheduledSessionIds(): Set<string> {
    return new Set(
      [...this.executions.values()]
        .map((execution) => execution.sessionId)
        .filter((sessionId): sessionId is string => Boolean(sessionId)),
    );
  }

  getScheduledRunIds(): Set<string> {
    return new Set(
      [...this.executions.values()]
        .map((execution) => execution.runId)
        .filter((runId): runId is string => Boolean(runId)),
    );
  }

  create(input: {
    projectId?: string | null;
    agentId: string;
    hour: number;
    minute: number;
    runner: RunRunner;
    workspace: string;
    model: string;
    sandbox: RunConfig["sandbox"];
    approvalPolicy: RunConfig["approvalPolicy"];
    reasoningEffort: ReasoningEffort;
    skills: SelectedSkillRef[];
  }): AgentSchedule {
    if (input.projectId) projectStore.getProject(input.projectId);
    const agent = discoverAgents().find((item) => item.id === input.agentId);
    if (!agent) throw new Error("Agent not found");

    const now = Date.now();
    const time: AgentScheduleTime = {
      hour: input.hour,
      minute: input.minute,
      timezone: TEHRAN_TIMEZONE,
    };
    const schedule: AgentSchedule = {
      id: `schedule_${now}_${Math.random().toString(36).slice(2, 8)}`,
      agentId: agent.id,
      agentPath: agent.path,
      agentName: agent.name,
      status: "active",
      time,
      nextRunAt: nextTehranDailyRun(time, now),
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      runConfig: {
        projectId: input.projectId,
        runner: normalizeRunRunner(input.runner),
        workspace: input.workspace,
        model: input.model,
        reasoningEffort: normalizeReasoningEffort(input.reasoningEffort),
        sandbox: input.sandbox,
        approvalPolicy: input.approvalPolicy,
        skills: normalizeSelectedSkillRefs(input.skills),
      },
    };

    this.schedules.set(schedule.id, schedule);
    this.persist();
    this.scheduleTimer();
    return schedule;
  }

  updateStatus(scheduleId: string, status: AgentSchedule["status"]): AgentSchedule | null {
    return this.update(scheduleId, { status });
  }

  update(
    scheduleId: string,
    patch: {
      status?: AgentSchedule["status"];
      model?: string;
      reasoningEffort?: ReasoningEffort;
      hour?: number;
      minute?: number;
    },
  ): AgentSchedule | null {
    const current = this.schedules.get(scheduleId);
    if (!current) return null;
    const now = Date.now();
    const nextTime: AgentScheduleTime = {
      hour: patch.hour ?? current.time.hour,
      minute: patch.minute ?? current.time.minute,
      timezone: current.time.timezone || TEHRAN_TIMEZONE,
    };
    const timeChanged = nextTime.hour !== current.time.hour || nextTime.minute !== current.time.minute;
    const nextStatus = patch.status ?? current.status;
    const next: AgentSchedule = {
      ...current,
      status: nextStatus,
      time: nextTime,
      updatedAt: now,
      nextRunAt: nextStatus === "active"
        ? (timeChanged || patch.status === "active" || current.nextRunAt === null
          ? nextTehranDailyRun(nextTime, now)
          : current.nextRunAt)
        : null,
      runConfig: {
        ...current.runConfig,
        model: patch.model?.trim() || current.runConfig.model,
        reasoningEffort: patch.reasoningEffort !== undefined
          ? normalizeReasoningEffort(patch.reasoningEffort)
          : normalizeReasoningEffort(current.runConfig.reasoningEffort),
      },
    };
    this.schedules.set(scheduleId, next);
    this.persist();
    this.scheduleTimer();
    return next;
  }

  delete(scheduleId: string): boolean {
    const deleted = this.schedules.delete(scheduleId);
    if (deleted) {
      this.persist();
      this.scheduleTimer();
    }
    return deleted;
  }

  runNow(scheduleId: string): AgentScheduleExecution | null {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) return null;
    return this.executeSchedule(schedule, Date.now());
  }

  onRunLifecycle(event: RunLifecycleEvent): void {
    const executionId = this.executionByRunId.get(event.run.id);
    if (!executionId) return;
    const execution = this.executions.get(executionId);
    if (!execution) return;

    if (event.kind === "updated") {
      const sessionId = runSessionId(event.run);
      if (sessionId && sessionId !== execution.sessionId) {
        this.executions.set(executionId, { ...execution, sessionId });
        this.persist();
      }
      return;
    }

    if (event.kind !== "completed" && event.kind !== "failed" && event.kind !== "stopped") return;
    const next: AgentScheduleExecution = {
      ...execution,
      status: event.kind,
      completedAt: Date.now(),
      sessionId: runSessionId(event.run),
      error: event.kind === "failed" ? event.run.lastError || "Run failed" : execution.error,
    };
    this.executions.set(executionId, next);
    this.persist();
  }

  flushSync(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    writeJsonAtomicSync(AGENT_SCHEDULES_PATH, this.snapshot());
  }

  private normalizeSchedule(schedule: AgentSchedule, now: number): AgentSchedule {
    const time: AgentScheduleTime = {
      hour: schedule.time.hour,
      minute: schedule.time.minute,
      timezone: TEHRAN_TIMEZONE,
    };
    return {
      ...schedule,
      time,
      status: schedule.status === "paused" ? "paused" : "active",
      nextRunAt: schedule.status === "paused" ? null : nextTehranDailyRun(time, now),
      runConfig: {
        ...schedule.runConfig,
        runner: normalizeRunRunner(schedule.runConfig.runner),
        reasoningEffort: normalizeReasoningEffort(schedule.runConfig.reasoningEffort),
        skills: normalizeSelectedSkillRefs(schedule.runConfig.skills),
      },
    };
  }

  private scheduleTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const nextAt = [...this.schedules.values()]
      .filter((schedule) => schedule.status === "active" && schedule.nextRunAt !== null)
      .map((schedule) => schedule.nextRunAt as number)
      .sort((a, b) => a - b)[0];
    if (typeof nextAt !== "number") return;

    const delay = Math.min(Math.max(nextAt - Date.now(), 0), 60_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runDueSchedules();
      this.scheduleTimer();
    }, delay);
  }

  private runDueSchedules(): void {
    const now = Date.now();
    const due = [...this.schedules.values()]
      .filter((schedule) => schedule.status === "active" && schedule.nextRunAt !== null && schedule.nextRunAt <= now)
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));

    for (const schedule of due) {
      this.executeSchedule(schedule, schedule.nextRunAt || now);
    }
  }

  private executeSchedule(schedule: AgentSchedule, scheduledFor: number): AgentScheduleExecution {
    const executionId = `agent_exec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const execution: AgentScheduleExecution = {
      id: executionId,
      scheduleId: schedule.id,
      agentId: schedule.agentId,
      agentName: schedule.agentName,
      status: "queued",
      scheduledFor,
      startedAt: null,
      completedAt: null,
      sessionId: null,
      runId: null,
      error: null,
    };
    this.executions.set(execution.id, execution);

    const nextSchedule: AgentSchedule = {
      ...schedule,
      lastRunAt: scheduledFor,
      updatedAt: Date.now(),
      nextRunAt: schedule.status === "active"
        ? nextTehranDailyRun(schedule.time, Math.max(Date.now(), scheduledFor + 60_000))
        : null,
    };
    this.schedules.set(schedule.id, nextSchedule);

    const failExecution = (status: "failed" | "skipped", message: string): AgentScheduleExecution => {
      const failed: AgentScheduleExecution = {
        ...execution,
        status,
        completedAt: Date.now(),
        error: message,
      };
      this.executions.set(execution.id, failed);
      this.persist();
      this.scheduleTimer();
      return failed;
    };

    const agent = discoverAgents().find((item) => item.id === schedule.agentId && item.path === schedule.agentPath);
    if (!agent || !agent.prompt.trim()) {
      return failExecution("failed", `Agent file is missing, unreadable, or empty: ${schedule.agentPath}`);
    }

    if (!this.runManager.hasCapacity()) {
      return failExecution("skipped", `Agent capacity unavailable (${runCapacity.getSettings().maxConcurrentRuns} slots; memory headroom required)`);
    }

    try {
      const started: AgentScheduleExecution = {
        ...execution,
        status: "running",
        startedAt: Date.now(),
      };
      this.executions.set(execution.id, started);
      const { run, sessionId } = this.startScheduledRun(nextSchedule, agent.prompt, started);
      const running: AgentScheduleExecution = {
        ...started,
        runId: run.id,
        sessionId,
      };
      this.executions.set(execution.id, running);
      this.executionByRunId.set(run.id, execution.id);
      this.persist();
      this.scheduleTimer();
      return running;
    } catch (error) {
      return failExecution("failed", error instanceof Error ? error.message : "Failed to start scheduled run");
    }
  }

  private persist(): void {
    writeJsonAtomicSync(AGENT_SCHEDULES_PATH, this.snapshot());
  }

  private snapshot(): PersistedAgentScheduleState {
    return {
      schedules: [...this.schedules.values()].sort((a, b) => a.createdAt - b.createdAt),
      executions: [...this.executions.values()]
        .sort((a, b) => Math.max(b.startedAt || 0, b.scheduledFor) - Math.max(a.startedAt || 0, a.scheduledFor))
        .slice(0, 500),
    };
  }
}

class TerminalManager extends EventEmitter {
  private terminals = new Map<string, ActiveTerminal>();
  private desktopSandbox = new Map<string, RunConfig["sandbox"]>();

  constructor(private readonly getDefaultWorkspace: () => string) {
    super();
  }

  getSession(sessionId: string): TerminalSessionSnapshot | null {
    const active = this.terminals.get(sessionId);
    if (!active) return null;
    return { ...active.session };
  }

  startSession(sessionId: string, workspace: string, sandbox: RunConfig["sandbox"] = "workspace-write"): TerminalSessionSnapshot {
    const existing = this.terminals.get(sessionId);
    if (existing?.session.status === "running") {
      if (!desktopMode || this.desktopSandbox.get(sessionId) === sandbox) return { ...existing.session };
      this.removeSession(sessionId);
    }

    const resolvedWorkspace = assertDesktopWorkspace(path.resolve(workspace || this.getDefaultWorkspace()));
    const shell = resolveTerminalShell();
    const shellName = path.basename(shell).toLowerCase();
    const useShellRc = process.env.TERMINAL_USE_SHELL_RC === "1";
    let shellArgs: string[] = [];
    if (process.platform !== "win32") {
      if (useShellRc) {
        shellArgs = ["-i"];
      } else if (shellName.includes("zsh")) {
        shellArgs = ["-f", "-i"];
      } else if (shellName.includes("bash")) {
        shellArgs = ["--noprofile", "--norc", "-i"];
      }
    }

    const shellCommand = desktopCommand(shell, shellArgs, resolvedWorkspace, sandbox);
    const usePty = process.env.TERMINAL_DISABLE_PTY !== "1" && nodePty !== null;
    const terminalEnv: NodeJS.ProcessEnv = {
      ...desktopRunnerEnvironment("codex", sandbox),
      TERM: process.env.TERM || "xterm-256color",
      COLORTERM: process.env.COLORTERM || "truecolor",
      PS1: process.env.TERMINAL_PS1 || "$ ",
      PROMPT: process.env.TERMINAL_PS1 || "$ ",
      PROMPT_EOL_MARK: "",
    };

    const now = Date.now();
    const snapshot: TerminalSessionSnapshot = {
      sessionId,
      status: "running",
      workspace: resolvedWorkspace,
      shell,
      pid: null,
      createdAt: now,
      updatedAt: now,
      output: "",
    };

    let active: ActiveTerminal | null = null;
    let ptyFailureMessage: string | null = null;

    if (usePty && nodePty) {
      try {
        const pty = nodePty.spawn(shellCommand.executable, shellCommand.args, {
          name: process.env.TERM || "xterm-256color",
          cols: Number(process.env.TERMINAL_COLS || 160),
          rows: Number(process.env.TERMINAL_ROWS || 40),
          cwd: resolvedWorkspace,
          env: terminalEnv,
        });
        snapshot.pid = pty.pid ?? null;
        active = { mode: "pty", pty, session: snapshot };
      } catch (error) {
        ptyFailureMessage = error instanceof Error ? error.message : String(error);
      }
    }

    if (!active) {
      try {
        const child = spawn(shellCommand.executable, shellCommand.args, {
          cwd: resolvedWorkspace,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          env: terminalEnv,
        });

        if (!child.stdin || !child.stdout || !child.stderr) {
          throw new Error("Failed to initialize terminal streams");
        }
        snapshot.pid = child.pid ?? null;
        active = { mode: "process", child, session: snapshot };
      } catch (error) {
        const base = error instanceof Error ? error.message : String(error);
        if (ptyFailureMessage) {
          throw new Error(`Terminal startup failed (pty: ${ptyFailureMessage}; fallback: ${base})`);
        }
        throw new Error(`Terminal startup failed: ${base}`);
      }
    }

    if (ptyFailureMessage) {
      const fallbackNote = `$ PTY unavailable (${ptyFailureMessage}). Using fallback terminal mode.\n`;
      snapshot.output = fallbackNote;
      snapshot.shell = `fallback:${shell}`;
    } else if (active.mode === "pty") {
      snapshot.shell = `pty:${shell}`;
    }

    this.terminals.set(sessionId, active);
    this.desktopSandbox.set(sessionId, sandbox);
    this.emitSse({
      kind: "terminal.started",
      at: now,
      sessionId,
      payload: { terminal: snapshot },
    });

    if (active.mode === "pty") {
      const pty = active.pty;
      const isCurrent = () => {
        const current = this.terminals.get(sessionId);
        return current?.mode === "pty" && current.pty === pty;
      };
      pty.onData((chunk: string) => {
        if (isCurrent()) this.handleOutputChunk(sessionId, "stdout", chunk);
      });
      pty.onExit((event: { exitCode: number; signal?: number }) => {
        if (isCurrent()) this.onTerminalExit(sessionId, event.exitCode ?? null, event.signal ?? null);
      });
    } else {
      const child = active.child;
      const isCurrent = () => {
        const current = this.terminals.get(sessionId);
        return current?.mode === "process" && current.child === child;
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        if (isCurrent()) this.handleOutputChunk(sessionId, "stdout", chunk.toString("utf8"));
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (isCurrent()) this.handleOutputChunk(sessionId, "stderr", chunk.toString("utf8"));
      });

      child.on("exit", (code, signal) => {
        if (isCurrent()) this.onTerminalExit(sessionId, code ?? null, signal ?? null);
      });
    }

    return { ...snapshot };
  }

  writeInput(sessionId: string, input: string): boolean {
    const active = this.terminals.get(sessionId);
    if (!active || active.session.status !== "running") return false;
    if (active.mode === "pty") {
      active.pty.write(input);
    } else {
      if (!active.child.stdin) return false;
      active.child.stdin.write(input);
    }
    active.session = { ...active.session, updatedAt: Date.now() };
    this.terminals.set(sessionId, active);
    return true;
  }

  interruptSession(sessionId: string): TerminalSessionSnapshot | null {
    const active = this.terminals.get(sessionId);
    if (!active) return null;
    if (active.session.status !== "running") return { ...active.session };
    if (active.mode === "process") {
      try {
        active.child.stdin?.write("\u0003");
      } catch {
        // best-effort
      }
      this.signalProcessTree(active.child.pid, "SIGINT");
    }
    this.sendSignal(active, "SIGINT");
    return { ...active.session };
  }

  stopSession(sessionId: string): TerminalSessionSnapshot | null {
    const active = this.terminals.get(sessionId);
    if (!active) return null;

    if (active.session.status !== "running") {
      return { ...active.session };
    }

    if (active.mode === "pty") {
      const targetPid = active.pty.pid;
      this.sendSignal(active, "SIGTERM");
      setTimeout(() => {
        const current = this.terminals.get(sessionId);
        if (!current || current.session.status !== "running" || current.mode !== "pty" || current.pty.pid !== targetPid) return;
        this.sendSignal(current, "SIGKILL");
      }, 1500);
    } else {
      const targetPid = active.child.pid;
      this.signalProcessTree(targetPid, "SIGTERM");
      this.sendSignal(active, "SIGTERM");

      setTimeout(() => {
        const current = this.terminals.get(sessionId);
        if (!current || current.session.status !== "running" || current.mode !== "process" || current.child.pid !== targetPid) return;
        this.signalProcessTree(targetPid, "SIGKILL");
        this.sendSignal(current, "SIGKILL");
      }, 1500);
    }

    return { ...active.session };
  }

  removeSession(sessionId: string): void {
    const active = this.terminals.get(sessionId);
    if (!active) return;
    if (active.session.status === "running") {
      this.sendSignal(active, "SIGKILL");
    }
    this.terminals.delete(sessionId);
    this.desktopSandbox.delete(sessionId);
  }

  shutdown(): void {
    for (const [sessionId, active] of this.terminals) {
      if (active.session.status === "running") {
        if (active.mode === "process") this.signalProcessTree(active.child.pid, "SIGKILL");
        this.sendSignal(active, "SIGKILL");
      }
      this.terminals.delete(sessionId);
      this.desktopSandbox.delete(sessionId);
    }
  }

  private handleOutputChunk(sessionId: string, stream: "stdout" | "stderr", text: string): void {
    if (!text) return;
    const cleaned = sanitizeTerminalChunk(text);
    if (!cleaned) return;
    const active = this.terminals.get(sessionId);
    if (!active) return;

    const merged = `${active.session.output}${cleaned}`;
    const output = merged.length > TERMINAL_HISTORY_MAX_CHARS
      ? merged.slice(merged.length - TERMINAL_HISTORY_MAX_CHARS)
      : merged;

    const nextSession: TerminalSessionSnapshot = {
      ...active.session,
      output,
      updatedAt: Date.now(),
    };
    this.terminals.set(sessionId, { ...active, session: nextSession });

    this.emitSse({
      kind: "terminal.output",
      at: Date.now(),
      sessionId,
      payload: {
        sessionId,
        stream,
        text: cleaned,
      },
    });
  }

  private emitSse(evt: SseEvent): void {
    this.emit("sse", evt);
  }

  private onTerminalExit(sessionId: string, code: number | null, signal: number | string | null): void {
    const current = this.terminals.get(sessionId);
    if (!current) return;
    const stoppedSession: TerminalSessionSnapshot = {
      ...current.session,
      status: "stopped",
      pid: null,
      updatedAt: Date.now(),
    };
    this.terminals.set(sessionId, {
      ...current,
      session: stoppedSession,
    });

    this.emitSse({
      kind: "terminal.stopped",
      at: Date.now(),
      sessionId,
      payload: {
        terminal: stoppedSession,
        code,
        signal,
      },
    });
  }

  private sendSignal(active: ActiveTerminal, signal: NodeJS.Signals): void {
    if (active.mode === "pty") {
      try {
        if (signal === "SIGINT") {
          active.pty.write("\u0003");
        } else {
          active.pty.kill(signal);
        }
      } catch {
        // ignore signal errors
      }
      return;
    }

    const pid = active.child.pid;
    if (!pid) return;
    try {
      if (process.platform !== "win32") {
        // Try the whole process group first (foreground command + shell).
        process.kill(-pid, signal);
        return;
      }
      active.child.kill(signal);
    } catch {
      // ignore and retry direct pid below
    }

    try {
      if (process.platform !== "win32") {
        // Fallback to direct child pid if process-group signal failed.
        process.kill(pid, signal);
        return;
      }
      active.child.kill(signal);
    } catch {
      // ignore signal errors
    }
  }

  private signalProcessTree(rootPid: number | undefined, signal: NodeJS.Signals): void {
    if (!rootPid || rootPid <= 0 || process.platform === "win32") return;
    const visited = new Set<number>();
    const queue: number[] = [rootPid];

    while (queue.length > 0) {
      const pid = queue.shift();
      if (!pid || visited.has(pid)) continue;
      visited.add(pid);
      for (const child of getChildPids(pid)) {
        if (!visited.has(child)) queue.push(child);
      }
    }

    const ordered = [...visited].sort((a, b) => b - a);
    for (const pid of ordered) {
      try {
        process.kill(pid, signal);
      } catch {
        // ignore missing-process or permission errors
      }
    }
  }
}

function ensurePlanModeFile(): void {
  if (!fs.existsSync(PLAN_MODE_FILE_PATH) || !fs.statSync(PLAN_MODE_FILE_PATH).isFile()) {
    throw new Error(`Plan mode requires ${PLAN_MODE_FILE_PATH}, but the file was not found.`);
  }
}

function readPlanModeInstructions(): string {
  ensurePlanModeFile();
  return fs.readFileSync(PLAN_MODE_FILE_PATH, "utf8").trim();
}

function buildPlanModePrompt(prompt: string, instructions = readPlanModeInstructions()): string {
  return [
    "Plan mode is enabled for this turn.",
    `Read and follow this file before doing anything else: ${PLAN_MODE_FILE_PATH}`,
    "Act according to that file for the entire response.",
    "If the file cannot be accessed from the current workspace, say so explicitly instead of guessing.",
    "",
    instructions,
    "",
    "User request:",
    prompt,
  ].join("\n");
}

function buildImageRenderContextPrompt(prompt: string, sessionId: string): string {
  if (!sessionId || prompt.includes("Luma image render context:")) return prompt;
  return [
    "Luma image render context:",
    `- Current Luma session_id: ${sessionId}`,
    "- When the user asks to see an image, asks to resend/show a generated image, or when you create an image file that should be shown in chat, call the MCP tool luma-images.show_image with this session_id.",
    "- The image tool accepts a local image path or HTTP(S) image URL, plus optional caption and alt text.",
    "- Do not say an image was sent, shown, displayed, or resent until luma-images.show_image succeeds.",
    "- If luma-images.show_image is unavailable or fails, say that the image display tool is unavailable and include the local file path if you found one.",
    "- The tool will reject images over 3 MB or taller than 1200 px; do not inline base64 images in your text response.",
    "",
    "User request:",
    prompt,
  ].join("\n");
}

/**
 * Keep Cursor CLI turns finite. Foreground servers leave the agent process
 * blocked, so Luma sessions stay "running" forever.
 */
function buildCursorRuntimePrompt(prompt: string): string {
  if (prompt.includes("Luma Cursor runtime rules:")) return prompt;
  return [
    "Luma Cursor runtime rules:",
    "- This run must finish. After your final answer, do not leave the agent blocked on a long-lived process.",
    "- Never run app servers, watchers, tunnels, or other long-lived processes in the foreground shell.",
    "- Start long-lived processes detached/backgrounded (preferred: pm2/systemd; else nohup … >/tmp/….log 2>&1 & echo $!), verify with a short curl/health check, then continue.",
    "- Prefer existing process managers already on the host when present.",
    "- Do not wait indefinitely for servers; background them, confirm they listen, then end the turn.",
    "",
    "User request:",
    prompt,
  ].join("\n");
}

function resolveEffectiveRunConfig(config: RunConfig): RunConfig {
  if (desktopMode) {
    assertDesktopWorkspace(config.workspace);
    assertDesktopRunnerAvailable(normalizeRunRunner(config.runner));
  }
  const attachments = normalizeAttachmentRefs(config.attachments);
  const skills = normalizeSelectedSkillRefs(config.skills);
  const agents = normalizeSelectedAgentRefs(config.agents);
  const askMode = Boolean(config.askMode) && !config.planMode;
  const base = {
    ...config,
    runner: normalizeRunRunner(config.runner),
    reasoningEffort: normalizeReasoningEffort(config.reasoningEffort),
    askMode,
    attachments,
    skills,
    agents,
  };
  if (!config.planMode && !askMode) return base;
  return {
    ...base,
    sandbox: "read-only",
    approvalPolicy: "never",
  };
}

function looksLikeApprovalIssue(lower: string): boolean {
  return (
    lower.includes("operation not permitted") ||
    lower.includes("read-only") ||
    lower.includes("rejected by user approval settings") ||
    lower.includes("network access is restricted") ||
    lower.includes("sandbox") ||
    lower.includes("outside of the project") ||
    lower.includes("not permitted")
  );
}

function stripAnsi(input: string): string {
  return input.replace(/\u001b\[[0-9;]*m/g, "");
}

function sanitizeTerminalChunk(input: string): string {
  if (!input) return "";

  let text = input;
  // Remove OSC sequences (title updates, etc.).
  text = text.replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "");
  // Remove CSI/control escape sequences.
  text = text.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
  // Remove carriage-return redraw artifacts.
  text = text.replace(/\r/g, "");

  while (/[^\n]\u0008/.test(text)) {
    text = text.replace(/[^\n]\u0008/g, "");
  }
  text = text.replace(/\u0008/g, "");
  return text;
}

function isBenignCodexStderr(text: string): boolean {
  const lower = stripAnsi(text).toLowerCase();
  return lower.includes("failed to record rollout items: thread")
    && lower.includes(" not found");
}

function toOptionalNumber(input: unknown): number | undefined {
  return typeof input === "number" ? input : undefined;
}

function readClaudeAssistantText(message: Record<string, unknown>): string {
  const payload = isRecord(message.message) ? message.message : {};
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      return "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

/** Cursor stream-json partials often include leading/trailing spaces as their own tokens — never trim. */
function readCursorAssistantText(message: Record<string, unknown>): string {
  const payload = isRecord(message.message) ? message.message : {};
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      return "";
    })
    .filter((text) => text.length > 0)
    .join("");
}

function mapCursorToolCall(
  callId: string,
  toolCall: Record<string, unknown>,
  completed: boolean,
): Record<string, unknown> | null {
  if (isRecord(toolCall.readToolCall)) {
    const args = isRecord(toolCall.readToolCall.args) ? toolCall.readToolCall.args : {};
    const pathValue = typeof args.path === "string" ? args.path : "file";
    const result = isRecord(toolCall.readToolCall.result) ? toolCall.readToolCall.result : {};
    const success = isRecord(result.success) ? result.success : {};
    const output = typeof success.content === "string" ? success.content : "";
    return {
      id: callId,
      type: "command_execution",
      command: `read ${pathValue}`,
      description: `Read ${pathValue}`,
      status: completed ? "completed" : "in_progress",
      aggregated_output: output,
      exit_code: completed ? 0 : null,
    };
  }

  if (isRecord(toolCall.writeToolCall)) {
    const args = isRecord(toolCall.writeToolCall.args) ? toolCall.writeToolCall.args : {};
    const pathValue = typeof args.path === "string" ? args.path : "file";
    const result = isRecord(toolCall.writeToolCall.result) ? toolCall.writeToolCall.result : {};
    const success = isRecord(result.success) ? result.success : {};
    const absolutePath = typeof success.path === "string" ? success.path : pathValue;
    return {
      id: callId,
      type: "file_change",
      status: completed ? "completed" : "in_progress",
      path: absolutePath,
      changes: [{ path: absolutePath, kind: "write" }],
    };
  }

  if (isRecord(toolCall.function)) {
    const name = typeof toolCall.function.name === "string" ? toolCall.function.name : "tool";
    const rawArgs = toolCall.function.arguments;
    const argsText = typeof rawArgs === "string" ? rawArgs : rawArgs != null ? JSON.stringify(rawArgs) : "";
    const isMcp = name.includes(".") || name.toLowerCase().includes("mcp");
    if (isMcp) {
      const [server, tool] = name.includes(".") ? name.split(".", 2) : ["mcp", name];
      return {
        id: callId,
        type: "mcp_tool_call",
        server,
        tool: tool || name,
        status: completed ? "completed" : "in_progress",
        arguments: argsText,
        description: `MCP ${name}`,
      };
    }
    return {
      id: callId,
      type: "command_execution",
      command: argsText ? `${name} ${argsText}` : name,
      description: name,
      status: completed ? "completed" : "in_progress",
      aggregated_output: "",
      exit_code: completed ? 0 : null,
    };
  }

  // Generic fallback for other Cursor tool shapes (shell, grep, etc.)
  const keys = Object.keys(toolCall);
  if (keys.length === 0) return null;
  const key = keys[0] || "tool";
  const body = isRecord(toolCall[key]) ? toolCall[key] : {};
  const args = isRecord(body.args) ? body.args : {};
  const command = typeof args.command === "string"
    ? args.command
    : typeof args.query === "string"
      ? args.query
      : key.replace(/ToolCall$/, "");
  const result = isRecord(body.result) ? body.result : {};
  const success = isRecord(result.success) ? result.success : result;
  const output = typeof success.output === "string"
    ? success.output
    : typeof success.content === "string"
      ? success.content
      : typeof result.error === "string"
        ? result.error
        : "";
  const failed = Boolean(result.error) || Boolean(result.failure);
  return {
    id: callId,
    type: "command_execution",
    command,
    description: key.replace(/ToolCall$/, ""),
    status: completed ? (failed ? "failed" : "completed") : "in_progress",
    aggregated_output: output,
    exit_code: completed ? (failed ? 1 : 0) : null,
  };
}

function readClaudeAssistantThinking(message: Record<string, unknown>): string {
  const payload = isRecord(message.message) ? message.message : {};
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      if (item.type === "thinking" && typeof item.thinking === "string") return item.thinking;
      return "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function readClaudeToolUses(message: Record<string, unknown>): Array<{ id: string; name: string; input: unknown }> {
  const payload = isRecord(message.message) ? message.message : {};
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((item) => {
      if (!isRecord(item) || item.type !== "tool_use") return null;
      return {
        id: typeof item.id === "string" ? item.id : `claude_tool_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: typeof item.name === "string" ? item.name : "tool",
        input: item.input,
      };
    })
    .filter((item): item is { id: string; name: string; input: unknown } => item !== null);
}

function readClaudeToolDescription(input: Record<string, unknown>): string | undefined {
  if (typeof input.description === "string" && input.description.trim()) return input.description.trim();
  if (typeof input.title === "string" && input.title.trim()) return input.title.trim();
  return undefined;
}

function classifyClaudeToolUse(toolUse: { name: string; input: unknown }): ClaudeToolUseInfo {
  const input = isRecord(toolUse.input) ? toolUse.input : {};
  const description = readClaudeToolDescription(input);
  if (toolUse.name === "Bash" && typeof input.command === "string") {
    return {
      itemType: "command_execution",
      command: input.command,
      description,
    };
  }
  return {
    itemType: "mcp_tool_call",
    server: "claude",
    tool: toolUse.name,
    description,
  };
}

function buildClaudeToolItem(
  id: string,
  info: ClaudeToolUseInfo,
  input: unknown,
  output: string,
  isError = false,
  completed = Boolean(output),
): Record<string, unknown> {
  const status = completed ? (isError ? "failed" : "completed") : "in_progress";
  if (info.itemType === "command_execution") {
    return {
      id,
      type: "command_execution",
      command: info.command || "command",
      description: info.description,
      status,
      aggregated_output: output,
      exit_code: completed ? (isError ? 1 : 0) : null,
    };
  }

  return {
    id,
    type: "mcp_tool_call",
    status,
    server: info.server || "claude",
    tool: info.tool || "tool",
    description: info.description,
    arguments: input,
    result: output,
    error: isError ? output : undefined,
  };
}

function readClaudeUserMessageText(message: Record<string, unknown>): string {
  const payload = message.message as unknown;
  if (!isRecord(payload)) return "";
  const content = payload.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      if (item.type === "tool_result" && typeof item.content === "string") return item.content;
      return "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function readClaudeToolResults(message: Record<string, unknown>): Array<{ toolUseId: string; content: string; isError: boolean }> {
  const payload = isRecord(message.message) ? message.message : {};
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((item) => {
      if (!isRecord(item) || item.type !== "tool_result") return null;
      const toolUseId = typeof item.tool_use_id === "string" ? item.tool_use_id : "";
      if (!toolUseId) return null;
      return {
        toolUseId,
        content: readClaudeContentText(item.content),
        isError: item.is_error === true,
      };
    })
    .filter((item): item is { toolUseId: string; content: string; isError: boolean } => item !== null);
}

function readClaudeContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (typeof item === "string") return item;
      if (!isRecord(item)) return "";
      if (typeof item.text === "string") return item.text;
      if (typeof item.content === "string") return item.content;
      return "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function readClaudeResultUsage(message: Record<string, unknown>): RunRecord["usage"] {
  const usage = isRecord(message.usage) ? message.usage : null;
  const modelUsage = isRecord(message.modelUsage) ? message.modelUsage : null;
  if (!usage && !modelUsage) return null;

  if (usage) {
    return {
      inputTokens: toOptionalNumber(usage.input_tokens),
      outputTokens: toOptionalNumber(usage.output_tokens),
      cachedInputTokens: toOptionalNumber(usage.cache_read_input_tokens ?? usage.cached_input_tokens),
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  for (const value of Object.values(modelUsage || {})) {
    if (!isRecord(value)) continue;
    inputTokens += typeof value.inputTokens === "number" ? value.inputTokens : 0;
    outputTokens += typeof value.outputTokens === "number" ? value.outputTokens : 0;
    cachedInputTokens += typeof value.cacheReadInputTokens === "number" ? value.cacheReadInputTokens : 0;
  }
  return { inputTokens, outputTokens, cachedInputTokens };
}

function readClaudeSystemText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  if (typeof message.message === "string") return message.message;
  if (message.subtype === "permission_denied") {
    const toolName = typeof message.tool_name === "string" ? message.tool_name : "tool";
    const denial = typeof message.message === "string" ? message.message : "Permission denied";
    return `${toolName}: ${denial}`;
  }
  if (message.subtype === "compact_boundary" && isRecord(message.compact_metadata)) {
    const trigger = typeof message.compact_metadata.trigger === "string" ? message.compact_metadata.trigger : "context";
    const preTokens = typeof message.compact_metadata.pre_tokens === "number" ? message.compact_metadata.pre_tokens : null;
    const postTokens = typeof message.compact_metadata.post_tokens === "number" ? message.compact_metadata.post_tokens : null;
    const tokenText = preTokens !== null ? ` (${preTokens}${postTokens !== null ? ` -> ${postTokens}` : ""} tokens)` : "";
    return `Claude compacted context via ${trigger}${tokenText}.`;
  }
  if (message.subtype === "plugin_install") {
    const status = typeof message.status === "string" ? message.status : "updated";
    const name = typeof message.name === "string" ? ` ${message.name}` : "";
    const error = typeof message.error === "string" ? `: ${message.error}` : "";
    return `Claude plugin install${name} ${status}${error}`;
  }
  if (message.subtype === "worker_shutting_down") {
    const reason = typeof message.reason === "string" ? message.reason : "unknown";
    return `Claude worker is shutting down: ${reason}`;
  }
  if (message.subtype === "api_retry") {
    const attempt = typeof message.attempt === "number" ? message.attempt : null;
    const maxRetries = typeof message.max_retries === "number" ? message.max_retries : null;
    const error = typeof message.error === "string" ? message.error : "API request failed";
    const retry = attempt !== null && maxRetries !== null ? ` (${attempt}/${maxRetries})` : "";
    return `Claude retrying API request${retry}: ${error}`;
  }
  if (message.subtype === "local_command_output" && typeof message.content === "string") return message.content;
  if (message.subtype === "informational" && typeof message.content === "string") return message.content;
  // Task lifecycle events are used to name tool rows in the UI; skip chat noise.
  if (message.subtype === "task_started" || message.subtype === "task_progress" || message.subtype === "task_notification") {
    return "";
  }
  return "";
}

function isClaudePermissionDenial(input: unknown): input is ClaudePermissionDenial {
  return isRecord(input);
}

function readClaudePermissionDenialText(denial: ClaudePermissionDenial): string {
  const input = truncateText(JSON.stringify(denial.tool_input, null, 2), 800);
  return [`Claude permission denied for ${denial.tool_name}.`, input ? `Input:\n${input}` : ""].filter(Boolean).join("\n\n");
}

function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function ensureDataDir(): void {
  fs.mkdirSync(path.dirname(APP_STATE_PATH), { recursive: true });
  fs.mkdirSync(RUN_EVENTS_DIR, { recursive: true });
}

function runEventsPath(runId: string): string {
  return path.join(RUN_EVENTS_DIR, `${encodeURIComponent(runId)}.jsonl`);
}

function readRunEventsFromDisk(runId: string): RunEventEntry[] {
  const filePath = runEventsPath(runId);
  if (!fs.existsSync(filePath)) return [];
  return readEventTail(filePath);
}

/** Attach disk events for one-shot reads without permanently caching them on the run record. */
function runWithEvents(run: RunRecord): RunRecord {
  if (Array.isArray(run.events) && run.events.length > 0) return run;
  return { ...run, events: readRunEventsFromDisk(run.id) };
}

function writeRunEventsToDisk(runId: string, events: RunEventEntry[]): void {
  ensureDataDir();
  const filePath = runEventsPath(runId);
  if (!events.length) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return;
  }
  const payload = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, payload);
  fs.renameSync(tempPath, filePath);
}

function appendRunEventToDisk(runId: string, event: RunEventEntry): void {
  ensureDataDir();
  fs.appendFileSync(runEventsPath(runId), `${JSON.stringify(event)}\n`);
}

function deleteRunEventsFile(runId: string): void {
  const filePath = runEventsPath(runId);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

function slimRunForIndex(run: RunRecord): RunRecord {
  return { ...run, events: [] };
}

function loadPersistedUiState(defaultWorkspace: string): PersistedUiState {
  ensureDataDir();
  if (!fs.existsSync(APP_STATE_PATH)) {
    return { activeWorkspace: defaultWorkspace, manualWorkspaces: [] };
  }
  const parsed = safeJsonParse<PersistedUiState>(fs.readFileSync(APP_STATE_PATH, "utf8"), {
    activeWorkspace: defaultWorkspace,
    manualWorkspaces: [],
  });
  return {
    activeWorkspace: parsed.activeWorkspace || defaultWorkspace,
    manualWorkspaces: Array.isArray(parsed.manualWorkspaces) ? parsed.manualWorkspaces : [],
  };
}

function persistUiState(state: PersistedUiState): void {
  ensureDataDir();
  fs.writeFileSync(APP_STATE_PATH, JSON.stringify(state, null, 2));
}

function loadPersistedRuns(): { runs: RunRecord[]; approvals: ApprovalQueueItem[] } {
  ensureDataDir();
  if (!fs.existsSync(RUNS_PATH)) return { runs: [], approvals: [] };
  const parsed = safeJsonParse<{ runs: RunRecord[]; approvals: ApprovalQueueItem[] }>(fs.readFileSync(RUNS_PATH, "utf8"), {
    runs: [],
    approvals: [],
  });
  const runs = Array.isArray(parsed.runs) ? parsed.runs : [];
  const approvals = Array.isArray(parsed.approvals) ? parsed.approvals : [];

  let migratedInlineEvents = false;
  // Keep events on disk only — hydrating every run's jsonl into RAM is what made the
  // long-lived API process swell to ~1GB and GC-thrash after several days of use.
  const hydrated: RunRecord[] = runs.map((run) => {
    const inlineEvents = Array.isArray(run.events) ? run.events : [];
    if (inlineEvents.length > 0) {
      const diskEvents = readRunEventsFromDisk(run.id);
      const merged = diskEvents.length >= inlineEvents.length ? diskEvents : inlineEvents;
      writeRunEventsToDisk(run.id, merged);
      migratedInlineEvents = true;
    }
    return { ...run, events: [] };
  });

  if (migratedInlineEvents) {
    const backupDir = path.resolve(dataDir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.copyFileSync(RUNS_PATH, path.join(backupDir, `runs-before-events-split-${stamp}.json`));
    persistRuns(hydrated, approvals);
    // eslint-disable-next-line no-console
    console.log(`[luma-assistant/server] migrated inline run events to ${RUN_EVENTS_DIR}`);
  }

  return { runs: hydrated, approvals };
}

function persistRuns(runs: RunRecord[], approvals: ApprovalQueueItem[]): void {
  ensureDataDir();
  writeJsonAtomicSync(RUNS_PATH, {
    runs: runs.map(slimRunForIndex),
    approvals,
  });
}

function findUpFile(startDir: string, fileName: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, fileName);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveConfigWorkspaces(): { defaultWorkspace: string; options: WorkspaceOption[] } {
  if (desktopMode) return { defaultWorkspace: desktopWorkspaces()[0] || "", options: [] };
  const configPath = findUpFile(rootDir, "config.yaml") || path.resolve(rootDir, "config.yaml");
  if (!fs.existsSync(configPath)) {
    const cwd = process.cwd();
    return {
      defaultWorkspace: cwd,
      options: [
        {
          id: "cwd",
          name: "Current Workspace",
          path: cwd,
          source: "manual",
        },
      ],
    };
  }

  const text = fs.readFileSync(configPath, "utf8");
  const lines = text.split(/\r?\n/);

  let defaultWorkspace = process.cwd();
  const options: WorkspaceOption[] = [];
  let inRepos = false;

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.trim().startsWith("default_workspace:")) {
      const value = line.split(":").slice(1).join(":").trim().replace(/^['"]|['"]$/g, "");
      if (value) {
        defaultWorkspace = expandHome(value);
        options.push({
          id: "default_workspace",
          name: "Default Workspace",
          path: defaultWorkspace,
          source: "config-default",
        });
      }
      continue;
    }

    if (line.trim() === "repos:") {
      inRepos = true;
      continue;
    }

    if (!inRepos) continue;
    const match = line.match(/^\s{2}([^:]+):\s*(.+)$/);
    if (!match) continue;
    const name = match[1].trim();
    const repoPath = expandHome(match[2].trim().replace(/^['"]|['"]$/g, ""));

    options.push({
      id: `repo_${name}`,
      name,
      path: repoPath,
      source: "config-repo",
    });
  }

  const dedup = new Map<string, WorkspaceOption>();
  for (const option of options) dedup.set(option.path, option);

  return {
    defaultWorkspace,
    options: [...dedup.values()],
  };
}

function expandHome(value: string): string {
  if (!value.startsWith("~")) return value;
  return path.join(os.homedir(), value.slice(1));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function looksLikeEnvelopeMessage(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return normalized.startsWith("<user_instructions>")
    || normalized.startsWith("<environment_context>")
    || normalized.startsWith("<ide_context>")
    || normalized.startsWith("<turn_aborted>")
    || normalized.startsWith("luma image render context:")
    || normalized.startsWith("# agents.md instructions for")
    || normalized.startsWith("plan mode is enabled in the codex exec fallback path.");
}

function unwrapWrappedUserRequest(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("Plan mode is enabled for this turn.")) {
    const marker = "\n\nUser request:\n";
    const markerIndex = trimmed.indexOf(marker);
    if (markerIndex >= 0) {
      return trimmed.slice(markerIndex + marker.length).trim();
    }
  }

  const codexRequestMatch = trimmed.match(/(?:^|\n)## My request for Codex:\s*\n([\s\S]*)$/);
  if (codexRequestMatch?.[1]) {
    return codexRequestMatch[1].trim();
  }

  return trimmed;
}

function normalizeSessionTitle(raw: string, fallback: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback;

  const dashIndex = collapsed.indexOf("---");
  const trimmed = dashIndex >= 0 ? collapsed.slice(0, dashIndex).trim() : collapsed;
  const title = trimmed || fallback;

  return title.length > 160 ? `${title.slice(0, 157)}...` : title;
}

function isGeneratedSessionSummary(summary: string): boolean {
  return summary.trim().startsWith("Session in ");
}

function choosePreferredSessionSummary(entries: SessionHistoryEntry[]): string {
  const externalWithRealSummary = entries.find((entry) => !isLocalSessionSource(entry.source) && !isGeneratedSessionSummary(entry.summary));
  if (externalWithRealSummary) return externalWithRealSummary.summary;

  const realSummary = entries.find((entry) => !isGeneratedSessionSummary(entry.summary));
  if (realSummary) return realSummary.summary;

  return entries[0]?.summary || "";
}

function isLocalSessionSource(source: string): boolean {
  return source === LOCAL_SESSION_SOURCE || source === LEGACY_LOCAL_SESSION_SOURCE;
}

function isArchiveWorkspacePath(cwd: string): boolean {
  return /[\\/]archive[\\/]/i.test(cwd);
}

function extractMessageText(content: unknown): string {
  if (!Array.isArray(content)) return "";

  const parts = content
    .map((item) => {
      if (!isRecord(item)) return "";
      const type = typeof item.type === "string" ? item.type : "";
      if ((type === "input_text" || type === "output_text" || type === "text") && typeof item.text === "string") {
        return item.text;
      }
      return "";
    })
    .filter(Boolean);

  return parts.join("").trim();
}

function readSessionMessageRow(row: Record<string, unknown>): { role: "user" | "assistant"; text: string; at: number | null } | null {
  if (row.type === "message" && (row.role === "user" || row.role === "assistant")) {
    const text = extractMessageText(row.content);
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) || null : null;
    return text ? { role: row.role, text, at } : null;
  }

  if (row.type === "response_item" && isRecord(row.payload) && row.payload.type === "message" && (row.payload.role === "user" || row.payload.role === "assistant")) {
    const text = extractMessageText(row.payload.content);
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) || null : null;
    return text ? { role: row.payload.role, text, at } : null;
  }

  return null;
}

function extractFirstUserMessage(lines: string[]): string {
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = safeJsonParse<Record<string, unknown>>(line, {});
    const message = readSessionMessageRow(row);
    if (!message || message.role !== "user") continue;

    const candidate = unwrapWrappedUserRequest(message.text);
    if (!candidate) continue;
    if (!looksLikeEnvelopeMessage(candidate)) return candidate;
  }

  return "";
}

function getCodexSessionsRoot(): string {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
}

function listCodexSessionFiles(): string[] {
  const root = getCodexSessionsRoot();
  if (!fs.existsSync(root)) return [];

  const files: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop() as string;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        stack.push(full);
      } else if (name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  }

  files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files;
}

function readCodexSessionFile(file: string): { entry: SessionHistoryEntry; lines: string[] } | null {
  if (file.toLowerCase().includes(`${path.sep}archived${path.sep}`)) return null;

  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  let payload: Record<string, unknown> | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    const row = safeJsonParse<Record<string, unknown>>(line, {});
    if (row.type !== "session_meta" || !isRecord(row.payload)) continue;
    payload = row.payload;
    break;
  }

  if (!payload) return null;

  const id = typeof payload.id === "string" ? payload.id : path.basename(file);
  const timestamp = typeof payload.timestamp === "string" ? payload.timestamp : new Date(fs.statSync(file).mtimeMs).toISOString();
  const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
  const source = typeof payload.source === "string" ? payload.source : "unknown";
  const firstMessage = extractFirstUserMessage(lines);
  const summary = normalizeSessionTitle(firstMessage, `Session in ${cwd || "unknown cwd"}`);

  return {
    entry: {
      id,
      timestamp,
      cwd,
      source,
      model: typeof payload.model === "string" ? payload.model : undefined,
      cliVersion: typeof payload.cli_version === "string" ? payload.cli_version : undefined,
      summary,
    },
    lines,
  };
}

function loadCodexSessionHistory(limit = 0, options?: { includeExec?: boolean }): SessionHistoryEntry[] {
  const files = listCodexSessionFiles();
  const selected = limit > 0 ? files.slice(0, limit) : files;

  const out: SessionHistoryEntry[] = [];
  for (const file of selected) {
    const parsed = readCodexSessionFile(file);
    if (!parsed) continue;
    if (!options?.includeExec && parsed.entry.source === "exec") continue;
    if (!isLocalSessionSource(parsed.entry.source) && isArchiveWorkspacePath(parsed.entry.cwd)) continue;
    out.push(parsed.entry);
  }

  return out;
}

function readCodexSessionMetaId(file: string): string | null {
  if (file.toLowerCase().includes(`${path.sep}archived${path.sep}`)) return null;

  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(65536);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      const chunk = buf.slice(0, bytes).toString("utf8");
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const row = safeJsonParse<Record<string, unknown>>(line, {});
        if (row.type !== "session_meta" || !isRecord(row.payload)) continue;
        return typeof row.payload.id === "string" ? row.payload.id : path.basename(file);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }

  return null;
}

function findCodexSessionFileById(sessionId: string): string | null {
  for (const file of listCodexSessionFiles()) {
    if (readCodexSessionMetaId(file) === sessionId) return file;
  }
  return null;
}

function loadCodexSessionTranscript(sessionId: string): SessionTranscriptResponse | null {
  const file = findCodexSessionFileById(sessionId);
  if (!file) return null;

  const parsed = readCodexSessionFile(file);
  if (!parsed || parsed.entry.id !== sessionId) return null;

  const baseAt = Date.parse(parsed.entry.timestamp) || fs.statSync(file).mtimeMs || Date.now();
  const entries: SessionTranscriptEntry[] = [];
  let index = 0;

  for (const line of parsed.lines) {
    if (!line.trim()) continue;
    const row = safeJsonParse<Record<string, unknown>>(line, {});
    const message = readSessionMessageRow(row);
    if (!message) continue;

    const text = message.role === "user" ? unwrapWrappedUserRequest(message.text) : message.text.trim();
    if (!text) continue;
    if (message.role === "user" && looksLikeEnvelopeMessage(text)) continue;

    entries.push({
      key: `${sessionId}_${index}`,
      role: message.role,
      text,
      at: message.at ?? (baseAt + index),
    });
    index += 1;
  }

  return {
    session: parsed.entry,
    entries,
  };
}

function readRunListItems(includeHistory: boolean): RunListItem[] {
  const localRuns = runManager.getRuns(false)
    .filter((run) => run.archivedAt === null)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const groupedLocalRuns = new Map<string, RunRecord[]>();
  for (const run of localRuns) {
    const sessionKey = runSessionId(run);
    const existing = groupedLocalRuns.get(sessionKey) || [];
    existing.push(run);
    groupedLocalRuns.set(sessionKey, existing);
  }

  const localItems = [...groupedLocalRuns.entries()].map(([sessionId, runs]) => {
    const orderedDesc = [...runs].sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
    const orderedAsc = [...runs].sort((a, b) => a.createdAt - b.createdAt);
    const latestRun = orderedDesc[0];
    const fallback = latestRun?.summary.trim() || "Session";
    const firstPrompt = orderedAsc.find((run) => run.config.prompt.trim())?.config.prompt.trim() || "";

    return {
      id: sessionId,
      name: normalizeRunListName(firstPrompt || fallback, fallback),
      status: latestRun?.status || "completed",
      updatedAt: latestRun ? (latestRun.updatedAt || latestRun.createdAt) : 0,
      runner: normalizeRunRunner(latestRun?.config.runner),
      model: latestRun?.config.model,
      reasoningEffort: latestRun ? normalizeReasoningEffort(latestRun.config.reasoningEffort) : undefined,
      sourceTag: "in-app" as const,
      sourceRaw: "in-app",
      sessionId,
      latestRunId: latestRun?.id || null,
      runCount: runs.length,
      workspace: latestRun?.config.workspace || "",
      historyOnly: false,
    };
  });

  if (!includeHistory) return localItems;

  const localConversationIds = new Set(localItems.map((item) => item.sessionId));
  const historyItems = loadCodexSessionHistory(0, { includeExec: true })
    .filter((entry) => !localConversationIds.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      name: normalizeRunListName(entry.summary, entry.id),
      status: "completed" as const,
      updatedAt: Date.parse(entry.timestamp) || 0,
      runner: "codex" as const,
      model: entry.model,
      sourceTag: normalizeRunSourceTag(entry.source, true),
      sourceRaw: entry.source,
      sessionId: entry.id,
      latestRunId: null,
      runCount: 0,
      workspace: entry.cwd,
      historyOnly: true,
    }));

  return [...localItems, ...historyItems].sort((a, b) => b.updatedAt - a.updatedAt);
}

function sliceRunListItems<T>(items: T[], limit: number, cursor: string | null): { items: T[]; nextCursor: string | null } {
  const offset = decodeCursor(cursor) ?? 0;
  const safeOffset = Math.min(Math.max(offset, 0), items.length);
  const nextItems = items.slice(safeOffset, safeOffset + limit);
  const nextOffset = safeOffset + nextItems.length;
  return {
    items: nextItems,
    nextCursor: nextOffset < items.length ? encodeCursor(nextOffset) : null,
  };
}

function readTextField(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => {
      if (!isRecord(item)) return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      return "";
    })
    .filter(Boolean)
    .join("");
}

function stringifyToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function readToolOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return stringifyToolValue(value);

  if (typeof value.output === "string" && value.output.trim()) return value.output;

  const contentText = readTextField(value.content);
  if (contentText.trim()) return contentText;

  if (value.structured_content !== null && value.structured_content !== undefined) {
    return stringifyToolValue(value.structured_content);
  }

  return stringifyToolValue(value);
}

function formatMcpToolCommand(server: unknown, tool: unknown, args: unknown): string {
  const serverName = typeof server === "string" && server.trim() ? server : "mcp";
  const toolName = typeof tool === "string" && tool.trim() ? tool : "tool";
  const argsText = stringifyToolValue(args) || "{}";
  return `${serverName}.${toolName}(${argsText})`;
}

function formatWebSearchCommand(item: Record<string, unknown>): string {
  const query = typeof item.query === "string" && item.query.trim() ? item.query : "search";
  return `search("${query}")`;
}

function parseRunFileChanges(item: Record<string, unknown>): RunMessageFileChange[] {
  const raw = Array.isArray(item.changes) ? item.changes : [];
  const result: RunMessageFileChange[] = [];
  for (const change of raw) {
    if (!isRecord(change)) continue;
    const filePath = typeof change.path === "string" ? change.path : "";
    if (!filePath) continue;
    result.push({
      kind: typeof change.kind === "string" ? change.kind : "modify",
      path: filePath,
      added: typeof change.added === "number" ? change.added : 0,
      removed: typeof change.removed === "number" ? change.removed : 0,
    });
  }
  return result;
}

function isPlanLike(itemType: string): boolean {
  const normalized = itemType.toLowerCase();
  return normalized === "plan" || normalized === "reasoning" || normalized.includes("todo");
}

function readPlanStepText(step: Record<string, unknown>): string {
  if (typeof step.step === "string" && step.step.trim()) return step.step.trim();
  if (typeof step.text === "string" && step.text.trim()) return step.text.trim();
  if (typeof step.content === "string" && step.content.trim()) return step.content.trim();
  if (typeof step.title === "string" && step.title.trim()) return step.title.trim();
  if (typeof step.description === "string" && step.description.trim()) return step.description.trim();
  return "";
}

function formatPlanSteps(steps: unknown[]): string {
  const lines = steps
    .map((step) => {
      if (typeof step === "string" && step.trim()) return `- [pending] ${step.trim()}`;
      if (!isRecord(step)) return "";
      const text = readPlanStepText(step);
      if (!text) return "";
      const status = typeof step.status === "string" && step.status.trim() ? step.status.trim() : "pending";
      return `- [${status}] ${text}`;
    })
    .filter(Boolean);
  return lines.length ? `Plan steps:\n${lines.join("\n")}` : "";
}

function resolvePlanText(item: Record<string, unknown>): string {
  if (typeof item.text === "string" && item.text.trim()) return item.text.trim();
  if (typeof item.explanation === "string" && item.explanation.trim()) return item.explanation.trim();
  if (typeof item.summary === "string" && item.summary.trim()) return item.summary.trim();

  for (const key of ["plan", "items", "todos", "steps", "entries"] as const) {
    const value = item[key];
    if (!Array.isArray(value)) continue;
    const formatted = formatPlanSteps(value);
    if (formatted) return formatted;
  }

  return readTextField(item.content).trim();
}

function truncatePreview(input: string, max = 120): string {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 3)}...`;
}

function buildRunMessageEntries(runInput: RunRecord): RunMessageEntry[] {
  const run = runWithEvents(runInput);
  const entries: RunMessageEntry[] = [];

  if (run.config.prompt.trim()) {
    entries.push({
      key: `${run.id}_user`,
      role: "user",
      title: "You",
      text: run.config.prompt.trim(),
      pending: false,
      at: run.createdAt,
      attachments: normalizeAttachmentRefs(run.config.attachments),
      meta: { runId: run.id },
    });
  }

  const commandByItemId = new Map<
    string,
    {
      itemId: string;
      at: number;
      command: string;
      description: string;
      output: string;
      status: string;
      exitCode: number | null;
      pending: boolean;
    }
  >();

  const fileChangeByItemId = new Map<
    string,
      {
        itemId: string;
        at: number;
        status: string;
        pending: boolean;
        changes: RunMessageFileChange[];
        errorMessage?: string;
        path?: string;
        durationMs?: number;
      }
    >();

  const mcpToolByItemId = new Map<
    string,
      {
        itemId: string;
        at: number;
        status: string;
        pending: boolean;
        server: string;
        tool: string;
        command: string;
        description: string;
        output: string;
        errorMessage?: string;
      }
    >();

  const webSearchByItemId = new Map<
    string,
      {
        itemId: string;
        at: number;
        status: string;
        pending: boolean;
        query: string;
        command: string;
        output: string;
      }
    >();

  const planByItemId = new Map<
    string,
    {
      itemId: string;
      at: number;
      title: string;
      text: string;
      pending: boolean;
    }
  >();

  const dedupe = new Set<string>();
  const orderedEvents = [...run.events].sort((a, b) => a.at - b.at);

  for (const event of orderedEvents) {
    const raw = (event.text || "").trim();
    if (!raw) continue;
    if (event.source === "stderr") continue;

    const parsed = safeJsonParse<Record<string, unknown>>(raw, {});
    if (!parsed || typeof parsed.type !== "string") continue;

    const parsedType = parsed.type;
    const item = isRecord(parsed.item) ? parsed.item : null;
    const itemId = item && typeof item.id === "string" ? item.id : `item_${event.id}`;
    const itemType = item && typeof item.type === "string" ? item.type : "";

    if (item) {
      const dedupeKey = `${run.id}:${itemId}:${parsedType}`;
      if (dedupe.has(dedupeKey)) continue;
      dedupe.add(dedupeKey);
    }

    if (itemType === "agent_message" && parsedType === "item.completed") {
      const text = typeof item?.text === "string" ? item.text : readTextField(item?.content);
      if (!text.trim()) continue;
      entries.push({
        key: `${run.id}_${itemId}_assistant`,
        role: "assistant",
        title: "Assistant",
        text,
        pending: false,
        at: event.at,
        meta: { runId: run.id },
      });
      continue;
    }

    if (isPlanLike(itemType) && (parsedType === "item.started" || parsedType === "item.updated" || parsedType === "item.completed")) {
      const text = resolvePlanText(item || {});
      const existing = planByItemId.get(itemId);
      if (!text && !existing) continue;

      const next = existing || {
        itemId,
        at: event.at,
        title: itemType === "reasoning" ? "Reasoning" : "Plan",
        text: "",
        pending: true,
      };
      if (text) next.text = text;
      next.title = itemType === "reasoning" ? "Reasoning" : "Plan";
      next.pending = parsedType !== "item.completed";
      planByItemId.set(itemId, next);
      continue;
    }

    if (itemType === "command_execution" && (parsedType === "item.started" || parsedType === "item.completed")) {
      const existing = commandByItemId.get(itemId) || {
        itemId,
        at: event.at,
        command: "command",
        description: "",
        output: "",
        status: parsedType === "item.started" ? "in_progress" : "completed",
        exitCode: null,
        pending: parsedType === "item.started",
      };

      if (event.at < existing.at) existing.at = event.at;
      if (typeof item?.command === "string" && item.command.trim()) existing.command = item.command;
      if (typeof item?.description === "string" && item.description.trim()) existing.description = item.description.trim();
      if (typeof item?.aggregated_output === "string") existing.output = item.aggregated_output;
      if (typeof item?.status === "string" && item.status.trim()) existing.status = item.status;
      if (typeof item?.exit_code === "number") existing.exitCode = item.exit_code;
      existing.pending = parsedType === "item.started" || existing.status === "in_progress";

      commandByItemId.set(itemId, existing);
      continue;
    }

    if (itemType === "file_change" && (parsedType === "item.started" || parsedType === "item.completed")) {
      const existing = fileChangeByItemId.get(itemId) || {
        itemId,
        at: event.at,
        status: parsedType === "item.started" ? "in_progress" : "completed",
        pending: parsedType === "item.started",
        changes: [] as RunMessageFileChange[],
        errorMessage: undefined,
        path: undefined,
        durationMs: undefined,
      };

      if (event.at < existing.at) existing.at = event.at;
      if (typeof item?.status === "string" && item.status.trim()) existing.status = item.status;
      if (typeof item?.error_message === "string") existing.errorMessage = item.error_message;
      if (typeof item?.path === "string") existing.path = item.path;
      if (typeof item?.duration_ms === "number") existing.durationMs = item.duration_ms;
      const changes = parseRunFileChanges(item || {});
      if (changes.length) existing.changes = changes;
      existing.pending = parsedType === "item.started" || existing.status === "in_progress";

      fileChangeByItemId.set(itemId, existing);
      continue;
    }

    if (itemType === "mcp_tool_call" && (parsedType === "item.started" || parsedType === "item.completed")) {
      const existing = mcpToolByItemId.get(itemId) || {
        itemId,
        at: event.at,
        status: parsedType === "item.started" ? "in_progress" : "completed",
        pending: parsedType === "item.started",
        server: typeof item?.server === "string" ? item.server : "mcp",
        tool: typeof item?.tool === "string" ? item.tool : "tool",
        command: formatMcpToolCommand(item?.server, item?.tool, item?.arguments),
        description: typeof item?.description === "string" ? item.description.trim() : "",
        output: "",
        errorMessage: undefined,
      };

      if (event.at < existing.at) existing.at = event.at;
      if (typeof item?.status === "string" && item.status.trim()) existing.status = item.status;
      if (typeof item?.server === "string" && item.server.trim()) existing.server = item.server;
      if (typeof item?.tool === "string" && item.tool.trim()) existing.tool = item.tool;
      if (typeof item?.description === "string" && item.description.trim()) existing.description = item.description.trim();
      existing.command = formatMcpToolCommand(existing.server, existing.tool, item?.arguments);
      const output = readToolOutputText(item?.result);
      if (output.trim()) existing.output = output;
      const errorMessage = readToolOutputText(item?.error);
      if (errorMessage.trim()) existing.errorMessage = errorMessage;
      existing.pending = parsedType === "item.started" || existing.status === "in_progress";

      mcpToolByItemId.set(itemId, existing);
      continue;
    }

    if (itemType === "web_search" && (parsedType === "item.started" || parsedType === "item.completed")) {
      const existing = webSearchByItemId.get(itemId) || {
        itemId,
        at: event.at,
        status: parsedType === "item.started" ? "in_progress" : "completed",
        pending: parsedType === "item.started",
        query: typeof item?.query === "string" ? item.query : "",
        command: formatWebSearchCommand(item || {}),
        output: "",
      };

      if (event.at < existing.at) existing.at = event.at;
      if (typeof item?.status === "string" && item.status.trim()) existing.status = item.status;
      if (typeof item?.query === "string") existing.query = item.query;
      existing.command = formatWebSearchCommand(item || {});
      const output = stringifyToolValue(item?.action);
      if (output.trim()) existing.output = output;
      existing.pending = parsedType === "item.started" || existing.status === "in_progress";

      webSearchByItemId.set(itemId, existing);
      continue;
    }

    if (itemType === "error") {
      const message = typeof item?.message === "string" ? item.message : raw;
      if (isSuppressedCodexErrorText(message)) continue;
      entries.push({
        key: `${run.id}_${itemId}_error`,
        role: "error",
        title: "Error",
        text: message,
        pending: false,
        at: event.at,
        meta: { runId: run.id },
      });
    }
  }

  const commandEntries = [...commandByItemId.values()].map((command) => ({
    key: `${run.id}_${command.itemId}_command`,
    role: "tool" as const,
    title: "Tool",
    text: command.description || `$ ${truncatePreview(command.command)}`,
    pending: command.pending,
    at: command.at,
    meta: {
      type: "commandexecution" as const,
      runId: run.id,
      status: command.status || (command.pending ? "in_progress" : "completed"),
      command: command.command,
      description: command.description || undefined,
      output: command.output,
      exitCode: command.exitCode,
    },
  }));

  const fileEntries = [...fileChangeByItemId.values()].map((change) => {
    const primaryPath = change.changes[0]?.path || change.path || "file change";
    const label = change.changes.length > 1 ? `${primaryPath} +${change.changes.length - 1} more` : primaryPath;
    const status = change.status || (change.pending ? "in_progress" : "completed");
    const summary = `${status}: ${label}`;
    return {
      key: `${run.id}_${change.itemId}_file_change`,
      role: "tool" as const,
      title: "Tool",
      text: summary,
      pending: change.pending,
      at: change.at,
      meta: {
        type: "filechange" as const,
        runId: run.id,
        status,
        fileChanges: change.changes,
        errorMessage: change.errorMessage,
        path: change.path,
        durationMs: change.durationMs,
      },
    };
  });

  const mcpEntries = [...mcpToolByItemId.values()].map((call) => ({
    key: `${run.id}_${call.itemId}_mcp_tool`,
    role: "tool" as const,
    title: "Tool",
    text: call.description || `MCP ${call.server}.${call.tool}`,
    pending: call.pending,
    at: call.at,
    meta: {
      type: "mcptoolcall" as const,
      runId: run.id,
      status: call.status || (call.pending ? "in_progress" : "completed"),
      command: call.command,
      description: call.description || undefined,
      output: call.output,
      server: call.server,
      tool: call.tool,
      errorMessage: call.errorMessage,
    },
  }));

  const webSearchEntries = [...webSearchByItemId.values()].map((search) => ({
    key: `${run.id}_${search.itemId}_web_search`,
    role: "tool" as const,
    title: "Tool",
    text: search.query ? `Web search: ${search.query}` : "Web search",
    pending: search.pending,
    at: search.at,
    meta: {
      type: "websearch" as const,
      runId: run.id,
      status: search.status || (search.pending ? "in_progress" : "completed"),
      command: search.command,
      output: search.output,
      query: search.query,
    },
  }));

  const planEntries = [...planByItemId.values()]
    .filter((plan) => plan.text.trim())
    .map((plan) => ({
      key: `${run.id}_${plan.itemId}_plan`,
      role: "plan" as const,
      title: plan.title,
      text: plan.text,
      pending: plan.pending,
      at: plan.at,
      meta: { runId: run.id },
    }));

  entries.push(...commandEntries, ...fileEntries, ...mcpEntries, ...webSearchEntries, ...planEntries);

  if (run.usage) {
    entries.push({
      key: `${run.id}_usage`,
      role: "system",
      title: "Usage",
      text: `Tokens: in ${run.usage.inputTokens ?? 0}, out ${run.usage.outputTokens ?? 0}, cached ${run.usage.cachedInputTokens ?? 0}`,
      pending: false,
      at: run.updatedAt,
      meta: { runId: run.id },
    });
  }

  return entries.sort((a, b) => a.at - b.at);
}

function isMissingLocalImageReadErrorText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return normalized.startsWith("codex could not read the local image at ")
    && normalized.includes("no such file or directory")
    && normalized.includes("os error 2");
}

/** Codex emits this as item.type=error, but it is only a skills-context warning. */
function isBenignCodexErrorItemText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (normalized.includes("skill descriptions were shortened to fit the skills context budget")) {
    return true;
  }
  if (normalized.includes("model metadata for") && normalized.includes("defaulting to fallback metadata")) return true;
  // Codex often drops the OpenAI WebSocket mid-turn and continues over HTTPS.
  // Treat that transport notice as non-fatal so the UI does not show a hard Error.
  if (normalized.includes("falling back from websockets to https transport")) {
    return true;
  }
  if (
    normalized.includes("stream disconnected before completion")
    && normalized.includes("websocket closed by server before response.completed")
  ) {
    return true;
  }
  return false;
}

function isSuppressedCodexErrorText(text: string): boolean {
  return isMissingLocalImageReadErrorText(text) || isBenignCodexErrorItemText(text);
}

/**
 * Codex may emit soft item.type=error notices (skills budget, WebSocket→HTTPS
 * fallback). Older Luma builds marked those runs failed even when the turn finished.
 */
function shouldHealBenignSkillsBudgetFailure(run: RunRecord): boolean {
  if (run.status !== "failed" || run.config?.runner !== "codex") return false;
  const events = readRunEventsFromDisk(run.id);
  const hasWarning = (run.lastError && isBenignCodexErrorItemText(run.lastError))
    || events.some(event => isBenignCodexErrorItemText(event.text || ""));
  return Boolean(hasWarning && codexTurnEvents(events).at(-1) === "turn.completed");
}

function recoverIncompleteCodexRun(run: RunRecord): "failed" | "stopped" | null {
  if (run.status !== "completed" || run.usage) return null;
  const events = codexTurnEvents(readRunEventsFromDisk(run.id));
  const terminal = events.at(-1);
  if (terminal === "turn.failed") return "failed";
  return events.includes("turn.started") && terminal !== "turn.completed" ? "stopped" : null;
}

function codexTurnEvents(events: RunEventEntry[]): string[] {
  return events.flatMap(event => {
    if (event.source !== "stdout") return [];
    const parsed = safeJsonParse<{ type?: string } | null>(event.text || "", null);
    return typeof parsed?.type === "string" && parsed.type.startsWith("turn.") ? [parsed.type] : [];
  });
}

function buildTranscriptMessageEntries(transcript: SessionTranscriptResponse): RunMessageEntry[] {
  return transcript.entries.filter((entry) => !isSuppressedCodexErrorText(entry.text)).map((entry) => ({
    key: `history_${entry.key}`,
    role: entry.role,
    title: entry.role === "user" ? "You" : "Assistant",
    text: entry.text,
    pending: false,
    at: entry.at,
  }));
}

function getLocalSessionRuns(sessionId: string): RunRecord[] {
  return runManager.getRuns(false)
    .filter((run) => run.archivedAt === null && runSessionId(run) === sessionId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function buildSessionMessageEntries(runs: RunRecord[]): RunMessageEntry[] {
  return runs
    .flatMap((run) => buildRunMessageEntries(run))
    .sort((a, b) => a.at - b.at);
}

function loadPaginatedRunMessages(runId: string, beforeCursor: string | null): { entries: RunMessageEntry[]; nextCursor: string | null } | null {
  const localSessionRuns = getLocalSessionRuns(runId);
  const localRun = localSessionRuns.length === 0 ? runManager.getRun(runId) : null;
  const entries = localSessionRuns.length > 0
    ? buildSessionMessageEntries(localSessionRuns)
    : localRun
      ? buildRunMessageEntries(localRun)
      : (() => {
          const transcript = loadCodexSessionTranscript(runId);
          return transcript ? buildTranscriptMessageEntries(transcript) : null;
        })();

  if (!entries) return null;

  const { start, end: safeEnd } = resolveCountedPageWindow(
    entries,
    beforeCursor,
    RUN_MESSAGE_PAGE_SIZE,
    (entry) => entry.role !== "tool",
  );
  return {
    entries: entries.slice(start, safeEnd),
    nextCursor: start > 0 ? encodeCursor(start) : null,
  };
}

function resolveCountedPageWindow<T>(
  items: T[],
  beforeCursor: string | null,
  limit: number,
  countsTowardLimit: (item: T) => boolean,
): { start: number; end: number } {
  const end = decodeCursor(beforeCursor) ?? items.length;
  const safeEnd = Math.min(Math.max(end, 0), items.length);
  let start = safeEnd;
  let counted = 0;

  while (start > 0) {
    const item = items[start - 1];
    if (countsTowardLimit(item)) {
      if (counted >= limit) break;
      counted += 1;
    }
    start -= 1;
  }

  return { start, end: safeEnd };
}

function messageKindForRole(role: ChatMessage["role"]): ChatMessage["kind"] {
  if (role === "tool") return "tool";
  if (role === "plan") return "plan";
  if (role === "system") return "system";
  if (role === "error") return "error";
  return "message";
}

function timelineEntryToChatMessage(sessionId: string, entry: RunMessageEntry, sequence: number): ChatMessage {
  return {
    id: entry.key,
    clientMessageId: null,
    sessionId,
    runId: entry.meta?.runId || null,
    role: entry.role,
    kind: messageKindForRole(entry.role),
    title: entry.title,
    text: entry.text,
    createdAt: entry.at,
    sequence,
    deliveryStatus: entry.pending ? "streaming" : "sent",
    attachments: normalizeAttachmentRefs(entry.attachments),
    meta: entry.meta ? { ...entry.meta } : undefined,
  };
}

function transcriptEntryToChatMessage(sessionId: string, entry: SessionTranscriptEntry, sequence: number): ChatMessage {
  return {
    id: `history_${entry.key}`,
    clientMessageId: null,
    sessionId,
    runId: null,
    role: entry.role,
    kind: "message",
    title: entry.role === "user" ? "You" : "Assistant",
    text: entry.text,
    createdAt: entry.at,
    sequence,
    deliveryStatus: "sent",
    attachments: [],
  };
}

const HISTORY_MESSAGE_DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

function isHistorySessionMessage(message: ChatMessage): boolean {
  return message.id.startsWith("history_");
}

function isTranscriptRenderableMessage(message: ChatMessage): boolean {
  return message.kind === "message" && (message.role === "user" || message.role === "assistant");
}

function historyDuplicateKey(message: ChatMessage): string {
  return `${message.role}\u0000${message.kind}\u0000${message.text.trim()}`;
}

function compareSessionMessages(left: ChatMessage, right: ChatMessage): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  if (isHistorySessionMessage(left) !== isHistorySessionMessage(right)) {
    return isHistorySessionMessage(left) ? 1 : -1;
  }
  return left.id.localeCompare(right.id);
}

function isLocalOutgoingUserMessage(message: ChatMessage): boolean {
  return message.role === "user" && message.kind === "message" && message.id.startsWith("msg_");
}

function isProjectedRunUserMessage(message: ChatMessage): boolean {
  return message.role === "user" && message.kind === "message" && message.id.startsWith("run_") && message.id.endsWith("_user");
}

function fileChangePath(message: ChatMessage): string {
  const firstChange = Array.isArray(message.meta?.fileChanges) ? message.meta.fileChanges[0] : null;
  if (firstChange && typeof firstChange.path === "string" && firstChange.path.trim()) {
    return firstChange.path.trim();
  }
  return typeof message.meta?.path === "string" ? message.meta.path.trim() : "";
}

function isDuplicateFileChangeMessage(left: ChatMessage, right: ChatMessage): boolean {
  if (left.role !== "tool" || right.role !== "tool" || left.kind !== "tool" || right.kind !== "tool") return false;
  if (left.meta?.type !== "filechange" || right.meta?.type !== "filechange") return false;
  if ((left.meta?.runId || null) !== (right.meta?.runId || null)) return false;
  if ((left.meta?.status || null) !== (right.meta?.status || null)) return false;
  if (left.text.trim() !== right.text.trim()) return false;
  if (fileChangePath(left) !== fileChangePath(right)) return false;
  return Math.abs(left.createdAt - right.createdAt) <= HISTORY_MESSAGE_DUPLICATE_WINDOW_MS;
}

function normalizeSessionMessages(messages: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  const order: string[] = [];
  for (const message of messages) {
    if (message.role === "user" && looksLikeEnvelopeMessage(message.text)) continue;
    if (!byId.has(message.id)) order.push(message.id);
    byId.set(message.id, message);
  }

  const dedupedById = order.map((id) => byId.get(id)).filter((message): message is ChatMessage => Boolean(message));
  const localMatches = new Map<string, ChatMessage[]>();
  for (const message of dedupedById) {
    if (isHistorySessionMessage(message) || !isTranscriptRenderableMessage(message)) continue;
    const key = historyDuplicateKey(message);
    const bucket = localMatches.get(key) || [];
    bucket.push(message);
    localMatches.set(key, bucket);
  }

  const dropHistoryIds = new Set<string>();
  for (const message of dedupedById) {
    if (!isHistorySessionMessage(message) || !isTranscriptRenderableMessage(message)) continue;
    const bucket = localMatches.get(historyDuplicateKey(message));
    if (!bucket?.length) continue;
    const matchIndex = bucket.findIndex(
      (candidate) => Math.abs(candidate.createdAt - message.createdAt) <= HISTORY_MESSAGE_DUPLICATE_WINDOW_MS,
    );
    if (matchIndex === -1) continue;
    dropHistoryIds.add(message.id);
    bucket.splice(matchIndex, 1);
  }

  const localUserMatches = new Map<string, ChatMessage[]>();
  for (const message of dedupedById) {
    if (!isLocalOutgoingUserMessage(message)) continue;
    const key = historyDuplicateKey(message);
    const bucket = localUserMatches.get(key) || [];
    bucket.push(message);
    localUserMatches.set(key, bucket);
  }

  const dropProjectedPromptIds = new Set<string>();
  for (const message of dedupedById) {
    if (!isProjectedRunUserMessage(message)) continue;
    const bucket = localUserMatches.get(historyDuplicateKey(message));
    if (!bucket?.length) continue;
    const matchIndex = bucket.findIndex(
      (candidate) => Math.abs(candidate.createdAt - message.createdAt) <= HISTORY_MESSAGE_DUPLICATE_WINDOW_MS,
    );
    if (matchIndex === -1) continue;
    dropProjectedPromptIds.add(message.id);
    bucket.splice(matchIndex, 1);
  }

  const sorted = dedupedById
    .filter((message) => !dropHistoryIds.has(message.id) && !dropProjectedPromptIds.has(message.id))
    .sort(compareSessionMessages);

  const normalized: ChatMessage[] = [];
  for (const message of sorted) {
    const previous = normalized[normalized.length - 1];
    if (previous && isDuplicateFileChangeMessage(previous, message)) {
      normalized[normalized.length - 1] = message;
      continue;
    }
    normalized.push(message);
  }

  return normalized;
}

function transcriptToChatMessages(sessionId: string, transcript: SessionTranscriptResponse): ChatMessage[] {
  return transcript.entries
    .filter((entry) => !isSuppressedCodexErrorText(entry.text))
    .map((entry, index) => transcriptEntryToChatMessage(sessionId, entry, index + 1));
}

function buildHistorySessionListItem(entry: SessionHistoryEntry): SessionListItem {
  return {
    id: entry.id,
    title: normalizeRunListName(entry.summary, entry.id),
    status: "completed",
    updatedAt: Date.parse(entry.timestamp) || 0,
    runner: "codex",
    model: entry.model,
    sourceTag: normalizeRunSourceTag(entry.source, true),
    sourceRaw: entry.source,
    workspace: entry.cwd,
    latestRunId: null,
    lastMessagePreview: entry.summary,
    messageCount: 0,
    historyOnly: true,
  };
}

function markScheduledSessionListItems(items: SessionListItem[]): SessionListItem[] {
  const scheduledSessionIds = agentScheduleManager.getScheduledSessionIds();
  const scheduledRunIds = agentScheduleManager.getScheduledRunIds();
  if (scheduledSessionIds.size === 0 && scheduledRunIds.size === 0) return items;

  return items.map((item) => {
    const scheduled =
      scheduledSessionIds.has(item.id) ||
      (item.latestRunId ? scheduledRunIds.has(item.latestRunId) : false);
    return scheduled ? { ...item, scheduled: true } : item;
  });
}

// Mark sessions that were created by the autonomous task orchestrator (runs carrying a taskId),
// so the UI can badge them. Uses in-memory runs only.
function markTaskSessionListItems(items: SessionListItem[]): SessionListItem[] {
  const byRun = new Map<string, { taskId: string; taskExecutionAt: number }>();
  const bySession = new Map<string, { taskId: string; taskExecutionAt: number }>();
  const attach = (runId: string | null, sessionId: string | null, taskId: string, at: number) => {
    const meta = { taskId, taskExecutionAt: at };
    if (runId) byRun.set(runId, meta);
    for (const alias of [runId, sessionId]) {
      if (!alias) continue;
      const id = projectStore.session(alias)?.id || alias;
      if ((bySession.get(id)?.taskExecutionAt ?? -Infinity) <= at) bySession.set(id, meta);
    }
  };
  // Scalar execution metadata keeps retries identifiable after run archival/restart.
  const executions = projectStore.db.prepare("SELECT run_id, session_id, task_id, created_at FROM task_executions WHERE run_id IS NOT NULL").all() as { run_id: string; session_id: string | null; task_id: string; created_at: number }[];
  for (const row of executions) attach(row.run_id, row.session_id, row.task_id, row.created_at);
  for (const run of runManager.getRuns(false)) {
    if (run.config?.taskId) attach(run.id, run.config.memorySessionId || run.sessionId, run.config.taskId, run.createdAt);
  }
  return items.map(item => {
    const meta = bySession.get(item.id) || (item.latestRunId ? byRun.get(item.latestRunId) : undefined);
    return meta ? { ...item, ...meta, fromTask: true } : item;
  });
}

function readSessionListItems(includeHistory: boolean): SessionListItem[] {
  // Read path must stay O(index): never reconcile/scan runs or message jsonl here.
  // Index freshness comes from write-time updates + startup/repair reconcile.
  const localItems = markTaskSessionListItems(markScheduledSessionListItems(messageStore.listLocalSessions())).map(item => ({ ...item, projectId: projectStore.projectForSession(item.id) }));
  if (!includeHistory) return localItems;

  const localIds = new Set(localItems.map((item) => item.id));
  const historyItems = loadCodexSessionHistory(0, { includeExec: true })
    .filter((entry) => !localIds.has(entry.id))
    .map((entry) => ({ ...buildHistorySessionListItem(entry), projectId: projectStore.projectForSession(entry.id) }));

  return markTaskSessionListItems(markScheduledSessionListItems([...localItems, ...historyItems])).sort((a, b) => b.updatedAt - a.updatedAt);
}

function repairSessionIndexFromRuns(): { sessionCount: number; durationMs: number } {
  const startedAt = Date.now();
  messageStore.reconcileWithRuns(runManager.getRuns(false));
  return {
    sessionCount: messageStore.listLocalSessions().length,
    durationMs: Date.now() - startedAt,
  };
}

function messageLogPath(sessionId: string): string {
  return path.join(MESSAGE_LOG_DIR, `${encodeURIComponent(sessionId)}.jsonl`);
}

function clearMessageErrorMeta(meta: ChatMessage["meta"] | undefined): ChatMessage["meta"] | undefined {
  if (!meta) return undefined;
  const { errorMessage, ...rest } = meta;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function normalizeMessageLogRow(row: ChatMessage): ChatMessage | null {
  if (typeof row.id !== "string" || typeof row.sessionId !== "string") return null;
  return {
    ...row,
    clientMessageId: typeof row.clientMessageId === "string" ? row.clientMessageId : null,
    runId: typeof row.runId === "string" ? row.runId : null,
    title: typeof row.title === "string" ? row.title : undefined,
    attachments: normalizeAttachmentRefs(row.attachments),
    meta: isRecord(row.meta) ? { ...row.meta } : undefined,
  };
}

function messageCountsTowardPageLimit(message: ChatMessage): boolean {
  return message.kind !== "tool" && message.role !== "tool";
}

function slimMessageForPage(message: ChatMessage): ChatMessage {
  const text = typeof message.text === "string" ? truncateText(message.text, MESSAGE_PAGE_TEXT_MAX_CHARS) : message.text;
  const meta = message.meta ? { ...message.meta } : undefined;
  if (meta && typeof meta.output === "string") {
    meta.output = truncateText(meta.output, MESSAGE_PAGE_TEXT_MAX_CHARS);
  }
  if (meta && typeof meta.command === "string" && meta.command.length > MESSAGE_PAGE_TEXT_MAX_CHARS) {
    meta.command = truncateText(meta.command, MESSAGE_PAGE_TEXT_MAX_CHARS);
  }
  return {
    ...message,
    text,
    attachments: normalizeAttachmentRefs(message.attachments),
    meta,
  };
}

function readMessageLog(sessionId: string): ChatMessage[] {
  const filePath = messageLogPath(sessionId);
  if (!fs.existsSync(filePath)) return [];

  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const ordered: ChatMessage[] = [];
  const indexById = new Map<string, number>();

  for (const line of lines) {
    if (!line.trim()) continue;
    const row = safeJsonParse<ChatMessage>(line, null as unknown as ChatMessage);
    const normalized = row ? normalizeMessageLogRow(row) : null;
    if (!normalized) continue;

    const existingIndex = indexById.get(normalized.id);
    if (existingIndex === undefined) {
      indexById.set(normalized.id, ordered.length);
      ordered.push(normalized);
    } else {
      ordered[existingIndex] = normalized;
    }
  }

  return ordered.sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);
}

/**
 * Read only the end of a JSONL message log to build the latest page.
 * Append-only upserts mean the newest version of each id is near the end,
 * so a reverse scan with first-seen-wins dedupe is enough for open-chat.
 */
function readMessageLogTail(
  sessionId: string,
  minCountedMessages: number,
): { messages: ChatMessage[]; reachedStart: boolean; fileSize: number } {
  const filePath = messageLogPath(sessionId);
  if (!fs.existsSync(filePath)) return { messages: [], reachedStart: true, fileSize: 0 };

  const fileSize = fs.statSync(filePath).size;
  if (fileSize <= 0) return { messages: [], reachedStart: true, fileSize };

  const fd = fs.openSync(filePath, "r");
  try {
    let position = fileSize;
    let leadingPartial = "";
    const newestFirst: ChatMessage[] = [];
    const seenIds = new Set<string>();
    let counted = 0;
    // Pull extra tool rows that sit between counted messages in the window.
    const maxRows = Math.max(minCountedMessages * 8, minCountedMessages + 40);

    while (position > 0 && counted < minCountedMessages && newestFirst.length < maxRows) {
      const readSize = Math.min(MESSAGE_LOG_TAIL_CHUNK_BYTES, position);
      position -= readSize;
      const buffer = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buffer, 0, readSize, position);
      const chunk = `${buffer.toString("utf8")}${leadingPartial}`;
      const lines = chunk.split(/\r?\n/);
      if (position > 0) {
        leadingPartial = lines.shift() || "";
      } else {
        leadingPartial = "";
      }

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (!line.trim()) continue;
        const row = safeJsonParse<ChatMessage>(line, null as unknown as ChatMessage);
        const normalized = row ? normalizeMessageLogRow(row) : null;
        if (!normalized || seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
        newestFirst.push(normalized);
        if (messageCountsTowardPageLimit(normalized)) counted += 1;
        if (counted >= minCountedMessages && newestFirst.length >= minCountedMessages) {
          // Keep scanning a little for trailing tool rows already in this chunk.
          if (newestFirst.length >= maxRows) break;
        }
      }
    }

    const reachedStart = position <= 0 && !leadingPartial.trim();
    if (position <= 0 && leadingPartial.trim()) {
      const row = safeJsonParse<ChatMessage>(leadingPartial, null as unknown as ChatMessage);
      const normalized = row ? normalizeMessageLogRow(row) : null;
      if (normalized && !seenIds.has(normalized.id)) {
        newestFirst.push(normalized);
      }
    }

    const messages = newestFirst
      .slice()
      .reverse()
      .sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);
    return { messages, reachedStart: position <= 0, fileSize };
  } finally {
    fs.closeSync(fd);
  }
}

function previewText(text: string): string {
  return truncatePreview(text.replace(/\s+/g, " ").trim(), 140);
}

class MessageStore {
  private sessions = new Map<string, SessionState>();

  private writeQueue = Promise.resolve();

  private snapshotTimer: NodeJS.Timeout | null = null;

  /** LRU order of session ids that currently hold message bodies in RAM. */
  private hotSessionOrder: string[] = [];

  constructor(
    private readonly messageDb: MessageDatabase,
    private readonly emitEvent: (event: SseEvent) => void,
  ) {}

  loadOrBackfill(runs: RunRecord[]): void {
    fs.mkdirSync(MESSAGE_LOG_DIR, { recursive: true });
    this.migrateJsonlToSqlite();
    const meta = this.loadMeta();
    if (fs.existsSync(SESSION_INDEX_PATH)) {
      this.loadFromDisk();
      this.reconcileWithRuns(runs.filter((run) => run.archivedAt === null));
      if (meta?.schemaVersion !== MESSAGE_STORE_SCHEMA_VERSION) {
        this.persistMetaSync();
      }
      return;
    }

    this.backfillFromRuns(runs.filter((run) => run.archivedAt === null));
    this.persistMetaSync();
  }

  private migrateJsonlToSqlite(): void {
    if (this.messageDb.getMeta("jsonl_migrated") === "1") return;
    const startedAt = Date.now();
    let fileCount = 0;
    let messageCount = 0;
    if (fs.existsSync(MESSAGE_LOG_DIR)) {
      for (const name of fs.readdirSync(MESSAGE_LOG_DIR)) {
        if (!name.endsWith(".jsonl")) continue;
        const sessionId = decodeURIComponent(name.slice(0, -".jsonl".length));
        const filePath = path.join(MESSAGE_LOG_DIR, name);
        messageCount += this.messageDb.importJsonlFile(sessionId, filePath);
        fileCount += 1;
        try {
          fs.renameSync(filePath, `${filePath}.migrated`);
        } catch {
          // keep original if rename fails; import is idempotent via replace
        }
      }
    }
    this.messageDb.setMeta("jsonl_migrated", "1");
    // eslint-disable-next-line no-console
    console.log(
      `[luma-assistant/message-db] migrated ${fileCount} jsonl files (${messageCount} messages) in ${Date.now() - startedAt}ms`,
    );
  }

  listLocalSessions(): SessionListItem[] {
    const titles = this.messageDb.getSessionTitles();
    return [...this.sessions.values()]
      .map((session) => ({ ...session.item, title: titles.get(session.item.id) || session.item.title }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  reconcileWithRuns(runs: RunRecord[]): void {
    const activeRuns = runs.filter((run) => run.archivedAt === null);
    const runById = new Map(activeRuns.map((run) => [run.id, run]));

    for (const [sessionId, state] of [...this.sessions.entries()]) {
      const latestRunId = state.item.latestRunId;
      if (!latestRunId) continue;

      const run = runById.get(latestRunId);
      if (!run) continue;

      const canonicalSessionId = runSessionId(run);
      if (!canonicalSessionId || canonicalSessionId === sessionId) continue;

      this.renameSession(sessionId, canonicalSessionId, latestRunId);
    }

    // Remove empty ghost sessions keyed by run id after remap to provider session ids.
    for (const [sessionId, state] of [...this.sessions.entries()]) {
      if (!sessionId.startsWith("run_")) continue;
      if (state.item.messageCount > 0) continue;
      const run = runById.get(sessionId);
      const canonical = run ? runProjectionSessionId(run) : null;
      if (canonical && canonical !== sessionId) {
        this.removeSession(sessionId);
        continue;
      }
      // Orphan empty run-keyed row with no live run, or run already bound elsewhere.
      if (!run || (run.sessionId && run.sessionId !== sessionId) || (run.threadId && run.threadId !== sessionId)) {
        this.removeSession(sessionId);
      }
    }

    const runsBySession = new Map<string, RunRecord[]>();
    for (const run of activeRuns) {
      const sessionId = runProjectionSessionId(run);
      if (!sessionId) continue;
      const existing = runsBySession.get(sessionId) || [];
      existing.push(run);
      runsBySession.set(sessionId, existing);
    }

    for (const [sessionId, sessionRuns] of runsBySession.entries()) {
      this.reconcileProjectedRunMessages(sessionId, sessionRuns);
    }
  }

  private reconcileProjectedRunMessages(sessionId: string, runs: RunRecord[]): void {
    if (runs.length === 0) return;

    const orderedDesc = [...runs].sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
    const orderedAsc = [...runs].sort((a, b) => a.createdAt - b.createdAt);
    const latestRun = orderedDesc[0];
    const firstPrompt = orderedAsc.find((run) => run.config.prompt.trim())?.config.prompt.trim() || "";
    const titleFallback = normalizeRunListName(firstPrompt || latestRun?.summary || "Session", latestRun?.summary || "Session");

    const state = this.ensureSession(sessionId, {
      title: titleFallback,
      workspace: latestRun?.config.workspace || "",
      status: latestRun?.status || "completed",
      runner: normalizeRunRunner(latestRun?.config.runner),
      sourceTag: "in-app",
      sourceRaw: "in-app",
    });

    // Reconcile is metadata-only. Message bodies stay owned by the write path /
    // jsonl hydrate; never rebuild or rewrite them during startup/repair.
    const nextUpdatedAt = Math.max(
      state.item.updatedAt,
      latestRun ? (latestRun.updatedAt || latestRun.createdAt) : 0,
    );
    const metadataChanged =
      state.item.status !== (latestRun?.status || state.item.status)
      || state.item.runner !== normalizeRunRunner(latestRun?.config.runner || state.item.runner)
      || state.item.model !== (latestRun?.config.model || state.item.model)
      || state.item.reasoningEffort !== (latestRun ? normalizeReasoningEffort(latestRun.config.reasoningEffort) : state.item.reasoningEffort)
      || state.item.workspace !== (latestRun?.config.workspace || state.item.workspace)
      || state.item.latestRunId !== (latestRun?.id || state.item.latestRunId)
      || state.item.updatedAt !== nextUpdatedAt
      || (!state.item.title.trim() && titleFallback !== state.item.title);

    if (!metadataChanged) return;

    state.item.status = latestRun?.status || state.item.status;
    state.item.runner = normalizeRunRunner(latestRun?.config.runner || state.item.runner);
    state.item.model = latestRun?.config.model || state.item.model;
    state.item.reasoningEffort = latestRun ? normalizeReasoningEffort(latestRun.config.reasoningEffort) : state.item.reasoningEffort;
    state.item.workspace = latestRun?.config.workspace || state.item.workspace;
    state.item.latestRunId = latestRun?.id || state.item.latestRunId;
    state.item.updatedAt = nextUpdatedAt;
    if (!state.item.title.trim()) state.item.title = titleFallback;
    this.syncSessionSource(state);
    this.scheduleSnapshot();
    this.emitSessionUpsert(state.item);
  }

  hasLocalSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getLocalSession(sessionId: string): SessionListItem | null {
    const state = this.sessions.get(sessionId);
    return state ? { ...state.item } : null;
  }

  getMessagesPage(sessionId: string, beforeCursor: string | null, limit = SESSION_MESSAGE_PAGE_SIZE): SessionMessagesResponse | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;

    const beforeId = typeof beforeCursor === "string" && beforeCursor.startsWith(MESSAGE_PAGE_BEFORE_ID_PREFIX)
      ? beforeCursor.slice(MESSAGE_PAGE_BEFORE_ID_PREFIX.length)
      : null;
    const legacyOffset = beforeId ? null : decodeCursor(beforeCursor);

    // Primary path: true SQLite paging (no full-session hydrate).
    if (beforeId !== null || legacyOffset === null) {
      const startedAt = Date.now();
      const page = this.messageDb.getMessagesPage({
        sessionId,
        beforeId,
        limit,
      });
      if (page.totalCount > 0 || this.messageDb.getMeta("jsonl_migrated") === "1" || !fs.existsSync(messageLogPath(sessionId))) {
        if (page.totalCount && state.item.messageCount !== page.totalCount) {
          state.item.messageCount = page.totalCount;
        }
        if (process.env.MESSAGE_PERF_LOG === "1") {
          // eslint-disable-next-line no-console
          console.log(
            `[luma-assistant/message-perf] sessions.messages.sqlite durationMs=${Date.now() - startedAt} pageMessages=${page.messages.length} total=${page.totalCount}`,
          );
        }
        return {
          sessionId,
          messages: page.messages
            .filter((message) => !(message.role === "error" && isSuppressedCodexErrorText(message.text || message.meta?.errorMessage || "")))
            .map(slimMessageForPage),
          nextCursor: page.nextBeforeId ? `${MESSAGE_PAGE_BEFORE_ID_PREFIX}${page.nextBeforeId}` : null,
          latestRunId: state.item.latestRunId,
        };
      }
    }

    // Legacy offset cursor or unmigrated jsonl fallback.
    this.ensureMessagesLoaded(state);

    const normalizedMessages = normalizeSessionMessages(state.messages).map((message, index) => ({
      ...message,
      sequence: index + 1,
    }));
    const normalizedChanged = normalizedMessages.length !== state.messages.length
      || normalizedMessages.some((message, index) => {
        const current = state.messages[index];
        return !current || current.id !== message.id || current.sequence !== message.sequence;
      });
    if (normalizedChanged) {
      state.messages = normalizedMessages;
      state.messageIds = new Map(normalizedMessages.map((message, index) => [message.id, index]));
      state.nextSequence = normalizedMessages.reduce((max, message) => Math.max(max, message.sequence), 0) + 1;
      state.item.messageCount = normalizedMessages.length;
      state.item.lastMessagePreview = previewText(normalizedMessages[normalizedMessages.length - 1]?.text || "");
      this.syncSessionSource(state);
      this.scheduleSnapshot();
      this.messageDb.replaceSessionMessages(sessionId, state.messages);
    }

    const { start, end: safeEnd } = resolveCountedPageWindow(
      state.messages,
      beforeCursor,
      limit,
      messageCountsTowardPageLimit,
    );
    return {
      sessionId,
      messages: state.messages
        .slice(start, safeEnd)
        .filter((message) => !(message.role === "error" && isSuppressedCodexErrorText(message.text || message.meta?.errorMessage || "")))
        .map(slimMessageForPage),
      nextCursor: start > 0 && state.messages[start]
        ? `${MESSAGE_PAGE_BEFORE_ID_PREFIX}${state.messages[start].id}`
        : null,
      latestRunId: state.item.latestRunId,
    };
  }

  acceptOutgoingMessage(sessionId: string, input: SendMessageInput): ChatMessage {
    const existing = this.sessions.get(sessionId);
    const hasInAppMessages = existing ? this.messageDb.hasLocalMessages(sessionId) : false;
    const shouldHydrateFromCodex = !existing
      || (existing.item.historyOnly && !hasInAppMessages && !existing.item.latestRunId);

    if (shouldHydrateFromCodex) {
      const transcript = loadCodexSessionTranscript(sessionId);
      if (transcript) {
        this.hydrateHistorySession(sessionId, transcript, input.workspace);
      }
    }

    const titleFallback = normalizeRunListName(input.text, "Session");
    const state = this.ensureSession(sessionId, {
      title: titleFallback,
      workspace: input.workspace,
      status: "queued",
      runner: input.runner,
      sourceTag: "in-app",
      sourceRaw: "in-app",
    });

    const createdAt = Date.now();
    const message: ChatMessage = {
      id: `msg_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
      clientMessageId: input.clientMessageId,
      sessionId,
      runId: null,
      role: "user",
      kind: "message",
      title: "You",
      text: input.text,
      createdAt,
      sequence: this.messageDb.nextSequence(sessionId),
      deliveryStatus: "pending",
      attachments: normalizeAttachmentRefs(input.attachments),
    };

    this.writeMessage(message);
    return message;
  }

  bindMessageToRun(sessionId: string, messageId: string, runId: string): void {
    this.updateStoredMessage(sessionId, messageId, (current) => ({
      ...current,
      runId,
      meta: {
        ...(clearMessageErrorMeta(current.meta) || {}),
        runId,
      },
    }));
  }

  markMessagePending(sessionId: string, messageId: string): void {
    this.updateStoredMessage(sessionId, messageId, (current) => ({
      ...current,
      deliveryStatus: "pending",
      meta: clearMessageErrorMeta(current.meta),
    }));
  }

  markMessageSent(sessionId: string, messageId: string): void {
    this.updateStoredMessage(sessionId, messageId, (current) => ({
      ...current,
      deliveryStatus: "sent",
      meta: clearMessageErrorMeta(current.meta),
    }));
  }

  markMessageFailed(sessionId: string, messageId: string, errorMessage: string): void {
    const next = this.updateStoredMessage(sessionId, messageId, (current) => ({
      ...current,
      deliveryStatus: "failed",
      meta: {
        ...(current.meta || {}),
        errorMessage,
      },
    }));
    if (!next) return;
    this.emitEvent({
      kind: "message.failed",
      at: Date.now(),
      sessionId,
      runId: next.runId || undefined,
      payload: { message: next as unknown as Record<string, unknown> },
    });
  }

  updateSessionFromRun(run: RunRecord, sessionIdOverride?: string | null): void {
    const sessionId = sessionIdOverride || runSessionId(run);
    const titleFallback = normalizeRunListName(run.config.prompt || run.summary || "Session", "Session");
    const state = this.ensureSession(sessionId, {
      title: titleFallback,
      workspace: run.config.workspace,
      status: run.status,
      runner: normalizeRunRunner(run.config.runner),
      sourceTag: "in-app",
      sourceRaw: "in-app",
    });

    this.markSessionInApp(state);
    state.item.status = run.status;
    state.item.runner = normalizeRunRunner(run.config.runner);
    state.item.model = run.config.model;
    state.item.reasoningEffort = normalizeReasoningEffort(run.config.reasoningEffort);
    state.item.updatedAt = run.updatedAt || run.createdAt;
    state.item.workspace = run.config.workspace;
    state.item.latestRunId = run.id;
    if (!state.item.title.trim()) {
      state.item.title = titleFallback;
    }
    this.scheduleSnapshot();
    this.emitSessionUpsert(state.item);
  }

  upsertGeneratedMessage(sessionId: string, message: Omit<ChatMessage, "sessionId" | "sequence"> & { sequence?: number }): ChatMessage {
    const state = this.ensureSession(sessionId, {
      title: "Session",
      workspace: "",
      status: "running",
      runner: "codex",
      sourceTag: "in-app",
      sourceRaw: "in-app",
    });
    const existing = this.messageDb.getMessage(sessionId, message.id);

    this.markSessionInApp(state);
    const next: ChatMessage = {
      ...message,
      sessionId,
      attachments: normalizeAttachmentRefs(message.attachments),
      sequence: existing?.sequence ?? message.sequence ?? this.messageDb.nextSequence(sessionId),
    };

    this.writeMessage(next);
    return next;
  }

  renameSession(previousSessionId: string, nextSessionId: string, latestRunId: string | null): void {
    if (!previousSessionId || previousSessionId === nextSessionId) return;
    const current = this.sessions.get(previousSessionId);
    if (!current) return;
    const customTitle = this.messageDb.getMeta(`session_title:${previousSessionId}`);
    if (customTitle && !this.messageDb.getMeta(`session_title:${nextSessionId}`)) this.messageDb.setMeta(`session_title:${nextSessionId}`, customTitle);
    this.ensureMessagesLoaded(current);

    const existingNext = this.sessions.get(nextSessionId);
    if (existingNext) this.ensureMessagesLoaded(existingNext);
    const mergedMessages = existingNext
      ? [...existingNext.messages, ...current.messages]
      : [...current.messages];
    mergedMessages.sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);

    const deduped: ChatMessage[] = [];
    const seen = new Map<string, number>();
    for (const message of mergedMessages) {
      const normalized = { ...message, sessionId: nextSessionId };
      const existingIndex = seen.get(normalized.id);
      if (existingIndex === undefined) {
        seen.set(normalized.id, deduped.length);
        deduped.push(normalized);
      } else {
        deduped[existingIndex] = normalized;
      }
    }

    const nextState: SessionState = {
      item: {
        ...(existingNext?.item || current.item),
        id: nextSessionId,
        updatedAt: Math.max(existingNext?.item.updatedAt || 0, current.item.updatedAt),
        latestRunId: latestRunId || existingNext?.item.latestRunId || current.item.latestRunId,
      },
      messages: deduped,
      messageIds: new Map(deduped.map((message, index) => [message.id, index])),
      nextSequence: deduped.reduce((max, message) => Math.max(max, message.sequence), 0) + 1,
      messagesHydrated: true,
    };

    nextState.item.messageCount = deduped.length;
    nextState.item.lastMessagePreview = previewText(deduped[deduped.length - 1]?.text || "");
    this.syncSessionSource(nextState);

    this.sessions.delete(previousSessionId);
    this.hotSessionOrder = this.hotSessionOrder.filter((id) => id !== previousSessionId);
    this.sessions.set(nextSessionId, nextState);
    this.touchHotSession(nextSessionId);
    // Finish the rename before lifecycle callbacks can append another message.
    this.messageDb.renameSession(previousSessionId, nextSessionId, deduped);
    nextState.messages = [];
    nextState.messageIds.clear();
    nextState.messagesHydrated = false;
    this.hotSessionOrder = this.hotSessionOrder.filter(id => id !== nextSessionId);
    this.scheduleSnapshot();
    this.emitSessionUpsert(nextState.item, previousSessionId);
  }

  removeSession(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return;
    this.sessions.delete(sessionId);
    this.messageDb.setMeta(`session_title:${sessionId}`, "");
    this.hotSessionOrder = this.hotSessionOrder.filter((id) => id !== sessionId);
    this.enqueueWrite(async () => {
      this.messageDb.deleteSession(sessionId);
    });
    this.scheduleSnapshot();
  }

  flushSync(): void {
    if (this.snapshotTimer !== null) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    writeJsonAtomicSync(SESSION_INDEX_PATH, this.listLocalSessions());
    this.persistMetaSync();
  }

  private loadMeta(): MessageStoreMeta | null {
    if (!fs.existsSync(MESSAGE_STORE_META_PATH)) return null;
    return safeJsonParse<MessageStoreMeta | null>(fs.readFileSync(MESSAGE_STORE_META_PATH, "utf8"), null);
  }

  private persistMetaSync(): void {
    writeJsonAtomicSync(MESSAGE_STORE_META_PATH, {
      schemaVersion: MESSAGE_STORE_SCHEMA_VERSION,
      backfilledAt: Date.now(),
    } satisfies MessageStoreMeta);
  }

  private loadFromDisk(): void {
    const rows = safeJsonParse<SessionListItem[]>(fs.readFileSync(SESSION_INDEX_PATH, "utf8"), []);
    this.sessions.clear();
    this.hotSessionOrder = [];
    for (const item of rows) {
      // Index-only load: message bodies stay on disk until a session is opened.
      const state: SessionState = {
        item: {
          ...item,
          runner: normalizeRunRunner(item.runner),
          lastMessagePreview: item.lastMessagePreview || "",
          messageCount: typeof item.messageCount === "number" ? item.messageCount : 0,
        },
        messages: [],
        messageIds: new Map(),
        nextSequence: (typeof item.messageCount === "number" ? item.messageCount : 0) + 1,
        messagesHydrated: false,
      };
      this.syncSessionSource(state);
      this.sessions.set(item.id, state);
    }
  }

  private backfillFromRuns(runs: RunRecord[]): void {
    this.sessions.clear();
    this.hotSessionOrder = [];
    fs.mkdirSync(MESSAGE_LOG_DIR, { recursive: true });

    const grouped = new Map<string, RunRecord[]>();
    for (const run of runs) {
      const key = runSessionId(run);
      const existing = grouped.get(key) || [];
      existing.push(run);
      grouped.set(key, existing);
    }

    for (const [sessionId, sessionRuns] of grouped.entries()) {
      const messages = buildSessionMessageEntries(sessionRuns)
        .map((entry, index) => timelineEntryToChatMessage(sessionId, entry, index + 1));
      const orderedDesc = [...sessionRuns].sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
      const orderedAsc = [...sessionRuns].sort((a, b) => a.createdAt - b.createdAt);
      const latestRun = orderedDesc[0];
      const firstPrompt = orderedAsc.find((run) => run.config.prompt.trim())?.config.prompt.trim() || "";

      const item: SessionListItem = {
        id: sessionId,
        title: normalizeRunListName(firstPrompt || latestRun?.summary || "Session", latestRun?.summary || "Session"),
        status: latestRun?.status || "completed",
        updatedAt: latestRun ? (latestRun.updatedAt || latestRun.createdAt) : 0,
        runner: normalizeRunRunner(latestRun?.config.runner),
        model: latestRun?.config.model,
        reasoningEffort: latestRun ? normalizeReasoningEffort(latestRun.config.reasoningEffort) : undefined,
        sourceTag: "in-app",
        sourceRaw: "in-app",
        workspace: latestRun?.config.workspace || "",
        latestRunId: latestRun?.id || null,
        lastMessagePreview: previewText(messages[messages.length - 1]?.text || firstPrompt || latestRun?.summary || ""),
        messageCount: messages.length,
        historyOnly: false,
      };

      const state: SessionState = {
        item,
        messages: [],
        messageIds: new Map(),
        nextSequence: messages.length + 1,
        messagesHydrated: false,
      };
      this.sessions.set(sessionId, state);
      this.messageDb.replaceSessionMessages(sessionId, messages);
    }

    writeJsonAtomicSync(SESSION_INDEX_PATH, this.listLocalSessions());
  }

  private ensureSession(
    sessionId: string,
    seed: Pick<SessionListItem, "title" | "workspace" | "status" | "runner" | "sourceTag" | "sourceRaw">,
  ): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;

    const state: SessionState = {
      item: {
        id: sessionId,
        title: seed.title,
        status: seed.status,
        runner: seed.runner,
        updatedAt: Date.now(),
        sourceTag: seed.sourceTag,
        sourceRaw: seed.sourceRaw,
        workspace: seed.workspace,
        latestRunId: null,
        lastMessagePreview: "",
        messageCount: 0,
        historyOnly: false,
      },
      messages: [],
      messageIds: new Map(),
      nextSequence: 1,
      messagesHydrated: true,
    };
    this.sessions.set(sessionId, state);
    this.touchHotSession(sessionId);
    this.scheduleSnapshot();
    this.emitSessionUpsert(state.item);
    return state;
  }

  private ensureMessagesLoaded(state: SessionState): void {
    if (state.messagesHydrated) {
      this.touchHotSession(state.item.id);
      return;
    }

    let messages = this.messageDb.loadSessionMessages(state.item.id);
    if (messages.length === 0) {
      // Fallback for any leftover unmigrated jsonl.
      messages = normalizeSessionMessages(readMessageLog(state.item.id)).map((message, index) => ({
        ...message,
        sessionId: state.item.id,
        sequence: message.sequence || index + 1,
      }));
      if (messages.length > 0) {
        this.messageDb.replaceSessionMessages(state.item.id, messages);
      }
    } else {
      messages = normalizeSessionMessages(messages).map((message, index) => ({
        ...message,
        sessionId: state.item.id,
        sequence: message.sequence || index + 1,
      }));
    }

    state.messages = messages;
    state.messageIds = new Map(messages.map((message, index) => [message.id, index]));
    state.nextSequence = messages.reduce((max, message) => Math.max(max, message.sequence), 0) + 1;
    state.item.messageCount = messages.length;
    if (!state.item.lastMessagePreview) {
      state.item.lastMessagePreview = previewText(messages[messages.length - 1]?.text || "");
    }
    state.messagesHydrated = true;
    this.syncSessionSource(state);
    this.touchHotSession(state.item.id);
    this.evictColdSessions();
  }

  private touchHotSession(sessionId: string): void {
    this.hotSessionOrder = this.hotSessionOrder.filter((id) => id !== sessionId);
    this.hotSessionOrder.push(sessionId);
  }

  private evictColdSessions(): void {
    while (this.hotSessionOrder.length > MESSAGE_STORE_HOT_SESSIONS) {
      const coldId = this.hotSessionOrder.shift();
      if (!coldId) break;
      const state = this.sessions.get(coldId);
      if (!state || !state.messagesHydrated) continue;
      if (state.item.status === "running" || state.item.status === "queued") {
        this.hotSessionOrder.push(coldId);
        // Avoid infinite loop if every hot session is busy.
        if (this.hotSessionOrder.filter((id) => {
          const s = this.sessions.get(id);
          return s && (s.item.status === "running" || s.item.status === "queued");
        }).length >= this.hotSessionOrder.length) {
          break;
        }
        continue;
      }
      state.messages = [];
      state.messageIds = new Map();
      state.messagesHydrated = false;
    }
  }

  private markSessionInApp(state: SessionState): void {
    if (state.item.sourceTag === "in-app" && state.item.sourceRaw === "in-app" && !state.item.historyOnly) {
      return;
    }

    state.item.sourceTag = "in-app";
    state.item.sourceRaw = "in-app";
    state.item.historyOnly = false;
  }

  private syncSessionSource(state: SessionState): void {
    const hasLocalEvidence =
      Boolean(state.item.latestRunId)
      || state.item.sourceTag === "in-app"
      || state.item.sourceRaw === "in-app"
      || (state.messagesHydrated && state.messages.some((message) => !message.id.startsWith("history_")));
    if (hasLocalEvidence) {
      this.markSessionInApp(state);
      return;
    }

    state.item.sourceTag = normalizeRunSourceTag(state.item.sourceRaw, state.item.historyOnly);
  }

  private writeMessage(message: ChatMessage, options?: { emitMessage?: boolean }): void {
    const state = this.ensureSession(message.sessionId, {
      title: "Session",
      workspace: "",
      status: "running",
      runner: "codex",
      sourceTag: "in-app",
      sourceRaw: "in-app",
    });
    this.markSessionInApp(state);
    const inserted = !this.messageDb.hasMessage(message.sessionId, message.id);
    // SQLite owns message bodies. Never hydrate a whole conversation for a single
    // streaming update; invalidate any legacy read cache after persisting below.
    state.nextSequence = Math.max(state.nextSequence, message.sequence + 1);
    state.messages = [];
    state.messageIds.clear();
    state.messagesHydrated = false;
    this.hotSessionOrder = this.hotSessionOrder.filter(id => id !== message.sessionId);
    state.item.updatedAt = Math.max(state.item.updatedAt, message.createdAt);
    if (inserted) state.item.messageCount += 1;
    state.item.lastMessagePreview = previewText(message.text);
    if (!state.item.title.trim() && message.role === "user") {
      state.item.title = normalizeRunListName(message.text, "Session");
    }

    this.messageDb.upsertMessage(message);
    this.scheduleSnapshot();
    if (options?.emitMessage !== false) {
      this.emitEvent({
        kind: "message.upsert",
        at: Date.now(),
        sessionId: message.sessionId,
        runId: message.runId || undefined,
        payload: { message: message as unknown as Record<string, unknown> },
      });
    }
    this.emitSessionUpsert(state.item);
  }

  private updateStoredMessage(
    sessionId: string,
    messageId: string,
    transform: (current: ChatMessage) => ChatMessage,
  ): ChatMessage | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    const current = this.messageDb.getMessage(sessionId, messageId);
    if (!current) return null;
    const next = transform(current);
    this.writeMessage(next);
    return next;
  }

  private hydrateHistorySession(sessionId: string, transcript: SessionTranscriptResponse, workspaceFallback: string): void {
    const historyItem = buildHistorySessionListItem(transcript.session);
    const historyMessages = transcriptToChatMessages(sessionId, transcript);
    const existing = this.sessions.get(sessionId);
    if (existing) this.ensureMessagesLoaded(existing);
    const existingHasLocalMessages = existing?.messages.some((message) => !message.id.startsWith("history_")) ?? false;

    const mergedMessages = existing
      ? [
          ...historyMessages,
          ...existing.messages.filter((message) => !message.id.startsWith("history_")),
        ]
      : historyMessages;

    const normalizedMessages = normalizeSessionMessages(mergedMessages).map((message, index) => ({
      ...message,
      sessionId,
      sequence: index + 1,
    }));
    const hasLocalEvidence =
      existingHasLocalMessages ||
      Boolean(existing?.item.latestRunId) ||
      existing?.item.sourceTag === "in-app" ||
      existing?.item.sourceRaw === "in-app" ||
      normalizedMessages.some((message) => !message.id.startsWith("history_"));

    const nextItem: SessionListItem = {
      id: sessionId,
      title: existing?.item.title?.trim() || historyItem.title,
      status: existing?.item.status || "completed",
      runner: normalizeRunRunner(existing?.item.runner || historyItem.runner),
      model: existing?.item.model || historyItem.model,
      reasoningEffort: existing?.item.reasoningEffort || historyItem.reasoningEffort,
      updatedAt: Math.max(
        existing?.item.updatedAt || 0,
        historyItem.updatedAt,
        normalizedMessages[normalizedMessages.length - 1]?.createdAt || 0,
      ),
      sourceTag: hasLocalEvidence ? "in-app" : historyItem.sourceTag,
      sourceRaw: hasLocalEvidence ? "in-app" : historyItem.sourceRaw,
      workspace: existing?.item.workspace || historyItem.workspace || workspaceFallback,
      latestRunId: existing?.item.latestRunId || null,
      lastMessagePreview: previewText(normalizedMessages[normalizedMessages.length - 1]?.text || historyItem.lastMessagePreview),
      messageCount: normalizedMessages.length,
      historyOnly: !hasLocalEvidence,
    };

    const nextState: SessionState = {
      item: nextItem,
      messages: normalizedMessages,
      messageIds: new Map(normalizedMessages.map((message, index) => [message.id, index])),
      nextSequence: normalizedMessages.length + 1,
      messagesHydrated: true,
    };

    this.sessions.set(sessionId, nextState);
    this.touchHotSession(sessionId);
    this.evictColdSessions();
    this.messageDb.replaceSessionMessages(sessionId, normalizedMessages);
    this.scheduleSnapshot();
    this.emitSessionUpsert(nextItem);
  }

  setTitle(sessionId: string, title: string): SessionListItem {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error("Session not found");
    this.messageDb.setMeta(`session_title:${sessionId}`, title);
    const item = { ...state.item, title };
    this.scheduleSnapshot();
    this.emitSessionUpsert(item);
    return item;
  }

  private emitSessionUpsert(item: SessionListItem, previousSessionId?: string): void {
    const title = this.messageDb.getMeta(`session_title:${item.id}`);
    if (title) item = { ...item, title };
    this.emitEvent({
      kind: "session.upsert",
      at: Date.now(),
      sessionId: item.id,
      runId: item.latestRunId || undefined,
      payload: {
        session: item as unknown as Record<string, unknown>,
        previousSessionId,
      },
    });
  }

  private scheduleSnapshot(): void {
    if (this.snapshotTimer !== null) {
      clearTimeout(this.snapshotTimer);
    }

    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      this.enqueueWrite(async () => {
        await writeJsonAtomic(SESSION_INDEX_PATH, this.listLocalSessions());
      });
    }, SESSION_INDEX_PERSIST_DEBOUNCE_MS);
  }

  private enqueueWrite(task: () => Promise<void>): void {
    this.writeQueue = this.writeQueue
      .then(task)
      .catch((error) => {
        // eslint-disable-next-line no-console
        console.error("[luma-assistant/message-store] write failed", error);
      });
  }
}

class OutboxProcessor {
  private items: MessageOutboxItem[] = [];

  private persistQueue = Promise.resolve();

  private timer: NodeJS.Timeout | null = null;

  private readonly busySessionIds = new Set<string>();

  private readonly busySessionIdsByRunId = new Map<string, Set<string>>();

  constructor(
    private readonly runManager: RunManager,
    private readonly messageStore: MessageStore,
    private readonly emitEvent: (event: SseEvent) => void,
    private readonly onRunStarted: (item: MessageOutboxItem, run: RunRecord) => void,
  ) {
    this.load();
  }

  wake(): void { this.scheduleProcessing(0); }

  enqueue(item: Omit<MessageOutboxItem, "id" | "attempts" | "status" | "nextAttemptAt" | "lastError" | "latestRunId" | "createdAt" | "updatedAt">): void {
    const now = Date.now();
    this.items.push({
      ...item,
      id: `outbox_${now}_${Math.random().toString(36).slice(2, 8)}`,
      attempts: 0,
      status: "pending",
      nextAttemptAt: now,
      lastError: null,
      latestRunId: null,
      createdAt: now,
      updatedAt: now,
    });
    this.persistSoon();
    this.emitOutboxUpdated();
    this.scheduleProcessing(0);
  }

  remapSession(previousSessionId: string, nextSessionId: string, runId?: string | null): void {
    if (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId) return;
    for (const item of this.items) {
      if (item.sessionId !== previousSessionId) continue;
      item.sessionId = nextSessionId;
      item.updatedAt = Date.now();
    }

    if (this.busySessionIds.has(previousSessionId)) {
      this.busySessionIds.add(nextSessionId);
    }

    if (runId) {
      const aliases = this.busySessionIdsByRunId.get(runId) || new Set<string>();
      aliases.add(previousSessionId);
      aliases.add(nextSessionId);
      this.busySessionIdsByRunId.set(runId, aliases);
    }

    this.persistSoon();
  }

  handleRunFinished(runId: string): void {
    const aliases = this.busySessionIdsByRunId.get(runId);
    if (aliases) {
      for (const alias of aliases) this.busySessionIds.delete(alias);
      this.busySessionIdsByRunId.delete(runId);
    }
    this.scheduleProcessing(0);
  }

  removeSession(sessionId: string): void {
    const next = this.items.filter((item) => item.sessionId !== sessionId);
    if (next.length === this.items.length) return;
    this.items = next;
    this.busySessionIds.delete(sessionId);
    this.persistSoon();
    this.emitOutboxUpdated();
  }

  retryFailedMessage(messageId: string): MessageOutboxItem | null {
    const item = this.items.find((row) => row.messageId === messageId && row.status === "failed");
    if (!item) return null;

    item.attempts = 0;
    item.status = "pending";
    item.nextAttemptAt = Date.now();
    item.lastError = null;
    item.updatedAt = Date.now();
    this.messageStore.markMessagePending(item.sessionId, item.messageId);
    this.persistSoon();
    this.emitOutboxUpdated();
    this.scheduleProcessing(0);
    return { ...item, attachments: normalizeAttachmentRefs(item.attachments), agents: normalizeSelectedAgentRefs(item.agents) };
  }

  flushSync(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    writeJsonAtomicSync(MESSAGE_OUTBOX_PATH, { items: this.items });
  }

  private load(): void {
    if (!fs.existsSync(MESSAGE_OUTBOX_PATH)) return;
    const payload = safeJsonParse<{ items: MessageOutboxItem[] }>(fs.readFileSync(MESSAGE_OUTBOX_PATH, "utf8"), { items: [] });
    this.items = (payload.items || []).map((item) => ({
      ...item,
      runner: normalizeRunRunner(item.runner),
      reasoningEffort: normalizeReasoningEffort(item.reasoningEffort),
      planMode: Boolean(item.planMode),
      askMode: Boolean(item.askMode),
      attachments: normalizeAttachmentRefs(item.attachments),
      skills: normalizeSelectedSkillRefs(item.skills),
      agents: normalizeSelectedAgentRefs(item.agents),
    }));
    if (this.items.some((item) => item.status === "pending" || item.status === "processing")) {
      this.scheduleProcessing(0);
    }
  }

  private emitOutboxUpdated(): void {
    this.emitEvent({
      kind: "outbox.updated",
      at: Date.now(),
      payload: {
        items: this.items.map((item) => ({
          id: item.id,
          sessionId: item.sessionId,
          status: item.status,
          attempts: item.attempts,
          nextAttemptAt: item.nextAttemptAt,
          latestRunId: item.latestRunId,
          messageId: item.messageId,
          lastError: item.lastError,
        })) as unknown as Record<string, unknown>,
      },
    });
  }

  private persistSoon(): void {
    this.persistQueue = this.persistQueue
      .then(() => writeJsonAtomic(MESSAGE_OUTBOX_PATH, { items: this.items }))
      .catch((error) => {
        // eslint-disable-next-line no-console
        console.error("[luma-assistant/outbox] persist failed", error);
      });
  }

  private scheduleProcessing(delayMs: number): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.processReadyItems();
    }, Math.max(0, delayMs));
  }

  private runnableQueueHeads(): MessageOutboxItem[] {
    const heads = new Map<string, MessageOutboxItem>();
    for (const item of this.items) {
      if (item.status !== "pending" || heads.has(item.sessionId)) continue;
      if (this.busySessionIds.has(item.sessionId) || this.runManager.isSessionActive(item.sessionId)) continue;
      heads.set(item.sessionId, item);
    }
    return [...heads.values()];
  }

  private async processReadyItems(): Promise<void> {
    const now = Date.now();
    const ready = this.runnableQueueHeads().filter((item) => (item.nextAttemptAt ?? 0) <= now);

    for (const item of ready) {
      if (this.busySessionIds.has(item.sessionId) || this.runManager.isSessionActive(item.sessionId)) {
        continue;
      }

      // Capacity is backpressure, not a failed message delivery attempt.
      if (!this.runManager.hasCapacity()) break;
      item.status = "processing";
      item.updatedAt = Date.now();
      this.persistSoon();
      this.emitOutboxUpdated();

      try {
        const run = this.runManager.startRun({
          projectId: item.projectId,
          memorySessionId: projectStore.ensureSession(item.sessionId, item.projectId).id,
          runner: item.runner,
          workspace: item.workspace,
          prompt: item.text,
          model: item.model,
          reasoningEffort: item.reasoningEffort,
          sandbox: item.sandbox,
          approvalPolicy: item.approvalPolicy,
          planMode: item.planMode,
          askMode: item.askMode,
          sessionId: item.provisionalSession ? undefined : item.sessionId,
          attachments: item.attachments,
          skills: item.skills,
          agents: item.agents,
        });

        item.latestRunId = run.id;
        this.messageStore.updateSessionFromRun(run, item.sessionId);
        this.messageStore.bindMessageToRun(item.sessionId, item.messageId, run.id);
        this.messageStore.markMessageSent(item.sessionId, item.messageId);
        this.busySessionIds.add(item.sessionId);
        this.busySessionIdsByRunId.set(run.id, new Set([item.sessionId]));
        this.onRunStarted(item, run);
        this.items = this.items.filter((row) => row.id !== item.id);
        this.persistSoon();
        this.emitOutboxUpdated();
      } catch (error) {
        item.attempts += 1;
        item.lastError = error instanceof Error ? error.message : "Failed to start run";
        item.updatedAt = Date.now();

        const retryDelay = MESSAGE_OUTBOX_RETRY_DELAYS_MS[item.attempts - 1];
        if (typeof retryDelay === "number") {
          item.status = "pending";
          item.nextAttemptAt = Date.now() + retryDelay;
        } else {
          item.status = "failed";
          item.nextAttemptAt = null;
          this.messageStore.markMessageFailed(item.sessionId, item.messageId, item.lastError);
        }

        this.persistSoon();
        this.emitOutboxUpdated();
      }
    }

    // A run's completion wakes blocked sessions. Only schedule a timer for
    // messages that can actually start, so busy sessions do not spin at 0ms.
    const nextPending = this.runnableQueueHeads().reduce((earliest, item) => Math.min(earliest, item.nextAttemptAt ?? 0), Infinity);
    // Also wake after memory pressure clears without requiring a run to finish.
    if (Number.isFinite(nextPending)) this.scheduleProcessing(this.runManager.hasCapacity()
      ? Math.max(0, nextPending - Date.now()) : 5000);
  }
}

class MessageProjector {
  private sessionIdByRunId = new Map<string, string>();

  constructor(
    private readonly messageStore: MessageStore,
    private readonly outboxBridge: {
      remapSession: (previousSessionId: string, nextSessionId: string, runId?: string | null) => void;
      handleRunFinished: (runId: string) => void;
    },
  ) {}

  registerRun(runId: string, sessionId: string): void {
    this.sessionIdByRunId.set(runId, sessionId);
  }

  onLifecycle(event: RunLifecycleEvent): void {
    if (event.kind === "updated" && event.previous) {
      const meaningfulChange = event.previous.status !== event.run.status
        || event.previous.sessionId !== event.run.sessionId
        || event.previous.threadId !== event.run.threadId
        || event.previous.summary !== event.run.summary
        || event.previous.lastError !== event.run.lastError
        || JSON.stringify(event.previous.usage) !== JSON.stringify(event.run.usage)
        || event.previous.changedFiles.join("\n") !== event.run.changedFiles.join("\n");
      if (!meaningfulChange) return;
    }

    const resolvedSessionId = this.sessionIdByRunId.get(event.run.id) || runProjectionSessionId(event.run);
    // Avoid creating ghost sessions keyed by run.id before the real session is bound
    // (Cursor/Codex provisional starts emit lifecycle with sessionId/threadId still null).
    if (!resolvedSessionId) return;

    this.messageStore.updateSessionFromRun(event.run, resolvedSessionId);
    if (event.kind === "completed" || event.kind === "failed" || event.kind === "stopped") {
      this.outboxBridge.handleRunFinished(event.run.id);
      this.sessionIdByRunId.delete(event.run.id);
    }

    const stoppedWithReason = event.kind === "stopped" && event.run.config.runner === "codex";
    if ((event.kind === "failed" || stoppedWithReason) && event.run.lastError && !isSuppressedCodexErrorText(event.run.lastError)) {
      const messageId = `${event.run.id}_${event.kind}`;
      this.messageStore.upsertGeneratedMessage(resolvedSessionId, {
        id: messageId,
        clientMessageId: null,
        runId: event.run.id,
        role: stoppedWithReason ? "system" : "error",
        kind: stoppedWithReason ? "system" : "error",
        title: stoppedWithReason ? "Stopped" : "Error",
        text: event.run.lastError,
        createdAt: event.run.updatedAt,
        deliveryStatus: stoppedWithReason ? "sent" : "failed",
        attachments: [],
        meta: { runId: event.run.id, errorMessage: event.run.lastError },
      });
    }
  }

  onParsed(event: RunParsedEvent): void {
    const type = typeof event.parsed.type === "string" ? event.parsed.type : "";
    const currentSessionId = this.sessionIdByRunId.get(event.runId) || runSessionId(event.run);

    if (type === "thread.started" && typeof event.parsed.thread_id === "string") {
      const actualSessionId = event.parsed.thread_id;
      if (currentSessionId !== actualSessionId) {
        this.messageStore.renameSession(currentSessionId, actualSessionId, event.run.id);
        this.outboxBridge.remapSession(currentSessionId, actualSessionId, event.run.id);
        this.sessionIdByRunId.set(event.runId, actualSessionId);
      } else {
        this.sessionIdByRunId.set(event.runId, actualSessionId);
      }
      // Drop empty run-id ghost sessions left by early lifecycle races.
      const runKeyed = this.messageStore.getLocalSession(event.run.id);
      if (runKeyed && runKeyed.id !== actualSessionId && runKeyed.messageCount === 0) {
        this.messageStore.removeSession(event.run.id);
      }
    }

    const sessionId = this.sessionIdByRunId.get(event.runId) || runSessionId(event.run);
    const item = isRecord(event.parsed.item) ? event.parsed.item : null;
    const itemId = item && typeof item.id === "string" ? item.id : null;
    const itemType = item && typeof item.type === "string" ? item.type : "";

    if (type === "turn.completed" && event.run.usage) {
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_usage`,
        clientMessageId: null,
        runId: event.run.id,
        role: "system",
        kind: "system",
        title: "Usage",
        text: `Tokens: in ${event.run.usage.inputTokens ?? 0}, out ${event.run.usage.outputTokens ?? 0}, cached ${event.run.usage.cachedInputTokens ?? 0}`,
        createdAt: event.run.updatedAt,
        deliveryStatus: "sent",
        attachments: [],
        meta: { runId: event.run.id },
      });
    }

    if (!type.startsWith("item.") || !itemId) return;

    if (itemType === "agent_message" && type === "item.completed") {
      const text = typeof item?.text === "string" ? item.text : readTextField(item?.content);
      if (!text.trim()) return;
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_${itemId}_assistant`,
        clientMessageId: null,
        runId: event.run.id,
        role: "assistant",
        kind: "message",
        title: "Assistant",
        text,
        createdAt: event.run.updatedAt,
        deliveryStatus: "sent",
        attachments: [],
        meta: { runId: event.run.id },
      });
      return;
    }

    if (isPlanLike(itemType) && (type === "item.started" || type === "item.updated" || type === "item.completed")) {
      const text = resolvePlanText(item || {});
      const messageId = `${event.run.id}_${itemId}_plan`;
      if (!text) {
        if (type === "item.completed") {
          this.messageStore.markMessageSent(sessionId, messageId);
        }
        return;
      }
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: messageId,
        clientMessageId: null,
        runId: event.run.id,
        role: "plan",
        kind: "plan",
        title: itemType === "reasoning" ? "Reasoning" : "Plan",
        text,
        createdAt: event.run.updatedAt,
        deliveryStatus: type === "item.completed" ? "sent" : "streaming",
        attachments: [],
        meta: { runId: event.run.id },
      });
      return;
    }

    if (itemType === "command_execution" && (type === "item.started" || type === "item.completed")) {
      const command = typeof item?.command === "string" && item.command.trim() ? item.command : "command";
      const description = typeof item?.description === "string" && item.description.trim() ? item.description.trim() : "";
      const status = typeof item?.status === "string" ? item.status : (type === "item.started" ? "in_progress" : "completed");
      const output = typeof item?.aggregated_output === "string" ? item.aggregated_output : "";
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_${itemId}_command`,
        clientMessageId: null,
        runId: event.run.id,
        role: "tool",
        kind: "tool",
        title: "Tool",
        text: description || `$ ${truncatePreview(command)}`,
        createdAt: event.run.updatedAt,
        deliveryStatus: type === "item.started" || status === "in_progress" ? "streaming" : "sent",
        attachments: [],
        meta: {
          type: "commandexecution",
          runId: event.run.id,
          status,
          command,
          description: description || undefined,
          output,
          exitCode: typeof item?.exit_code === "number" ? item.exit_code : null,
        },
      });
      return;
    }

    if (itemType === "mcp_tool_call" && (type === "item.started" || type === "item.completed")) {
      const status = typeof item?.status === "string" ? item.status : (type === "item.started" ? "in_progress" : "completed");
      const server = typeof item?.server === "string" && item.server.trim() ? item.server : "mcp";
      const tool = typeof item?.tool === "string" && item.tool.trim() ? item.tool : "tool";
      const description = typeof item?.description === "string" && item.description.trim() ? item.description.trim() : "";
      const output = readToolOutputText(item?.result);
      const errorMessage = readToolOutputText(item?.error);
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_${itemId}_mcp_tool`,
        clientMessageId: null,
        runId: event.run.id,
        role: "tool",
        kind: "tool",
        title: "Tool",
        text: description || `MCP ${server}.${tool}`,
        createdAt: event.run.updatedAt,
        deliveryStatus: type === "item.started" || status === "in_progress" ? "streaming" : "sent",
        attachments: [],
        meta: {
          type: "mcptoolcall",
          runId: event.run.id,
          status,
          command: formatMcpToolCommand(server, tool, item?.arguments),
          description: description || undefined,
          output,
          server,
          tool,
          errorMessage: errorMessage || undefined,
        },
      });
      return;
    }

    if (itemType === "web_search" && (type === "item.started" || type === "item.completed")) {
      const status = typeof item?.status === "string" ? item.status : (type === "item.started" ? "in_progress" : "completed");
      const query = typeof item?.query === "string" ? item.query : "";
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_${itemId}_web_search`,
        clientMessageId: null,
        runId: event.run.id,
        role: "tool",
        kind: "tool",
        title: "Tool",
        text: query ? `Web search: ${query}` : "Web search",
        createdAt: event.run.updatedAt,
        deliveryStatus: type === "item.started" || status === "in_progress" ? "streaming" : "sent",
        attachments: [],
        meta: {
          type: "websearch",
          runId: event.run.id,
          status,
          command: formatWebSearchCommand(item || {}),
          output: stringifyToolValue(item?.action),
          query,
        },
      });
      return;
    }

    if (itemType === "file_change" && (type === "item.started" || type === "item.completed")) {
      const changes = parseRunFileChanges(item || {});
      const primaryPath = changes[0]?.path || (typeof item?.path === "string" ? item.path : "file change");
      const status = typeof item?.status === "string" ? item.status : (type === "item.started" ? "in_progress" : "completed");
      const label = changes.length > 1 ? `${primaryPath} +${changes.length - 1} more` : primaryPath;
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_${itemId}_file_change`,
        clientMessageId: null,
        runId: event.run.id,
        role: "tool",
        kind: "tool",
        title: "Tool",
        text: `${status}: ${label}`,
        createdAt: event.run.updatedAt,
        deliveryStatus: type === "item.started" || status === "in_progress" ? "streaming" : "sent",
        attachments: [],
        meta: {
          type: "filechange",
          runId: event.run.id,
          status,
          fileChanges: changes,
          errorMessage: typeof item?.error_message === "string" ? item.error_message : undefined,
          path: typeof item?.path === "string" ? item.path : undefined,
          durationMs: typeof item?.duration_ms === "number" ? item.duration_ms : undefined,
        },
      });
      return;
    }

    if (itemType === "error") {
      const message = typeof item?.message === "string" ? item.message : "Unknown error";
      if (isSuppressedCodexErrorText(message)) return;
      this.messageStore.upsertGeneratedMessage(sessionId, {
        id: `${event.run.id}_${itemId}_error`,
        clientMessageId: null,
        runId: event.run.id,
        role: "error",
        kind: "error",
        title: "Error",
        text: message,
        createdAt: event.run.updatedAt,
        deliveryStatus: "failed",
        attachments: [],
        meta: { runId: event.run.id, errorMessage: message },
      });
    }
  }
}

const { defaultWorkspace, options: configWorkspaceOptions } = resolveConfigWorkspaces();
let uiState = loadPersistedUiState(defaultWorkspace);
if (desktopMode && !desktopWorkspaces().includes(uiState.activeWorkspace)) {
  uiState = { activeWorkspace: desktopWorkspaces()[0] || "", manualWorkspaces: [] };
}

const app = express();
const remoteRelay = cloudSessions ? new RemoteRelay(path.join(dataDir, "remote-devices.sqlite"), JWT_SECRET) : null;
app.use(express.json({ limit: "5mb" }));
app.use(
  cors({
    origin: [
      `http://localhost:${WEB_PORT}`,
      `http://127.0.0.1:${WEB_PORT}`,
      `http://0.0.0.0:${WEB_PORT}`,
    ],
    credentials: false,
  }),
);


app.post("/api/auth/login", (req, res) => {
  if (!AUTH_ENABLED) {
    res.status(503).json(apiErr("Password auth is not configured on server."));
    return;
  }

  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password) {
    res.status(400).json(apiErr("Password is required."));
    return;
  }

  if (password !== AUTH_PASSWORD) {
    res.status(401).json(apiErr("Invalid password."));
    return;
  }

  res.setHeader("Cache-Control", "no-store");
  if (cloudSessions) {
    res.json(apiOk(cloudSessions.issue()));
    return;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresIn = Math.max(60, AUTH_TOKEN_TTL_SECONDS);
  const token = jwt.sign(
    {
      sub: "luma-assistant-user",
      iat: nowSeconds,
    },
    JWT_SECRET,
    { expiresIn },
  );
  res.json(
    apiOk({
      token,
      expiresAt: (nowSeconds + expiresIn) * 1000,
      expiresInSeconds: expiresIn,
    }),
  );
});

app.all("/api/mcp/memory", (req, res) => { void memoryRuntime.handle(req, res); });
app.all("/api/mcp/tasks", (req, res) => { void taskRuntime.handle(req, res); });
if (remoteRelay) app.use("/api/remote/device", remoteRelay.pairing);
app.use(requireAuth);
if (remoteRelay) app.use("/api/remote", remoteRelay.devices);
if (AUTH_ENABLED) app.use("/api/speech", createSpeechRouter(path.join(dataDir, "speech-settings.json")));
app.post("/api/auth/activity", (_req, res) => {
  const token = res.locals.cloudSessionToken as string | undefined;
  const expiresAt = token && cloudSessions?.recordActivity(token);
  if (!expiresAt) {
    res.status(401).json(apiErr("Session expired."));
    return;
  }
  for (const client of sseClients) {
    if (client.locals.cloudSessionToken === token) client.locals.cloudSessionExpiresAt = expiresAt;
  }
  res.setHeader("Cache-Control", "no-store").json(apiOk({ expiresAt }));
});
app.post("/api/auth/logout", (_req, res) => {
  const token = res.locals.cloudSessionToken as string | undefined;
  if (token) {
    cloudSessions?.revoke(token);
    for (const client of sseClients) {
      if (client.locals.cloudSessionToken !== token) continue;
      sseClients.delete(client);
      client.end();
    }
  }
  res.setHeader("Cache-Control", "no-store").json(apiOk({ signedOut: true }));
});
app.get("/api/health", (_req, res) => res.json(apiOk({
  ready: true,
  desktop: desktopMode,
  uptimeSeconds: Math.floor(process.uptime()),
  memory: process.memoryUsage(),
  maxConcurrentRuns: runCapacity.getSettings().maxConcurrentRuns,
  memoryGuard: { version: 1, admission: true, streamBackpressure: true },
  capacity: runManager.capacityStatus(),
})));
app.get("/api/system/run-capacity", (_req, res) => res.json(apiOk(runManager.capacityStatus())));
app.put("/api/system/run-capacity", (req, res) => {
  try {
    runCapacity.update(req.body);
    outboxProcessor?.wake();
    res.json(apiOk(runManager.capacityStatus()));
  } catch (error) { res.status(400).json(apiErr(error instanceof Error ? error.message : "Invalid capacity settings")); }
});
if (desktopMode) {
  app.use((req, res, next) => {
    const requested = req.body?.workspace || req.query.workspace;
    try {
      if (typeof requested === "string" && requested) assertDesktopWorkspace(requested);
      if (req.body?.runner === "claude" || req.body?.runner === "cursor") assertDesktopRunnerAvailable(req.body.runner);
      next();
    } catch (error) { res.status(403).json(apiErr(error instanceof Error ? error.message : "Folder access denied")); }
  });
}

const runManager = new RunManager(CODEX_PATH);
const persisted = loadPersistedRuns();
runManager.loadPersisted(persisted.runs, persisted.approvals);

// --- Autonomous task orchestrator (Phase 4) -------------------------------------------------
const orchestratorStore = new OrchestratorStore(projectStore.db);
taskRuntime.executions = orchestratorStore;
const worktreeManager = new WorktreeManager(path.join(dataDir, "worktrees"));
const DEFAULT_RUNNER_MODEL: Record<string, string> = { claude: DEFAULT_CLAUDE_MODEL, codex: DEFAULT_CODEX_MODEL, cursor: DEFAULT_CURSOR_MODEL };
const taskOrchestrator = new TaskOrchestrator({
  projects: projectStore, tasks: taskStore, store: orchestratorStore,
  deviceId: process.env.LUMA_DEVICE_ID || os.hostname(),
  defaultEnvironment: desktopMode ? "desktop" : "cloud",
  log: message => console.log(`[orchestrator] ${message}`),
  runner: {
    hasCapacity: () => runManager.hasCapacity(),
    stopRun: runId => { try { runManager.stopRun(runId, "Stopped by orchestrator."); } catch { /* best effort */ } },
    startRun: ({ execution, task, snapshot }) => {
      const repo = task.repositoryId ? projectStore.getRepository(task.projectId, task.repositoryId) : null;
      const repoPath = repo ? (execution.environment === "desktop" ? repo.desktopPath : repo.cloudPath) : "";
      // Parallel runs on the same repo get an isolated git worktree + branch so no two workers
      // ever modify the same working directory. Falls back to the raw path for non-git workspaces.
      let workspace = repoPath || defaultWorkspace;
      if (repoPath && worktreeManager.isGitRepo(repoPath)) {
        const branch = task.gitBranch || WorktreeManager.branchName(task.seq, execution.id);
        const wt = worktreeManager.create(repoPath, branch, execution.id);
        workspace = wt.path;
        orchestratorStore.update(execution.id, { branch, worktree_path: wt.path });
      }
      const prompt = [
        task.systemPrompt ? task.systemPrompt.trim() : "",
        "You are an autonomous Luma task worker. Follow the luma-task-management skill exactly.",
        `Your assigned task is "${task.title}" (#${task.seq}). Call task_get_current and task_get_spec for the authoritative specification and acceptance criteria (snapshot ${snapshot.id}), read project context and prior decisions, then implement it.`,
        "Report progress, blockers and test results honestly via the luma-tasks tools, and request human review when required. Never fake tests, approvals, or completion; a finished run is not the same as a completed task.",
      ].filter(Boolean).join("\n\n");
      // Run exactly like a normal Luma session in this environment: use the app's default sandbox
      // (e.g. danger-full-access in cloud) so the luma-tasks MCP + shell work. A conservative
      // sandbox breaks MCP tool calls (approval/bwrap). Overridable per-run via the config.
      const cfg = orchestratorStore.getConfig();
      const run = runManager.startRun({
        projectId: task.projectId, taskId: task.id, executionId: execution.id,
        runner: execution.runner, workspace, prompt,
        model: task.model || DEFAULT_RUNNER_MODEL[execution.runner] || DEFAULT_CLAUDE_MODEL,
        reasoningEffort: (task.reasoningEffort || "high") as RunConfig["reasoningEffort"],
        sandbox: cfg.autonomousSandbox === "workspace-write" ? DEFAULT_SANDBOX : cfg.autonomousSandbox,
        approvalPolicy: cfg.autonomousApprovalPolicy, planMode: false, askMode: false,
        attachments: [], skills: [], agents: [],
      });
      return { runId: run.id, sessionId: run.sessionId };
    },
  },
});
taskOrchestrator.recover();
const sseClients = new Set<express.Response>();
projectStore.onChange = change => {
  broadcastSse({ kind: change.kind, at: Date.now(), payload: { ...change } });
  try {
    if (change.kind === "project.updated" && change.projectId && !change.sessionId) { const p = projectStore.getProject(change.projectId); emitSync("project", p.id, p.id, p.revision, { name: p.name, description: p.description, instructions: p.instructions, architecture: p.architecture, infrastructure: p.infrastructure, defaultBranch: p.defaultBranch }); }
    else if (change.kind === "repository.updated" && change.projectId && change.repositoryId) { const r = projectStore.getRepository(change.projectId, change.repositoryId); emitSync("repository", r.projectId, r.id, r.revision, { ...r }, r.deletedAt !== null); }
    else if (change.kind === "memory.updated" && change.projectId && change.memoryId) { const m = projectStore.getMemory(change.projectId, change.memoryId); emitSync("memory", m.projectId, m.id, m.revision, { title: m.title, content: m.content, category: m.category }, m.deletedAt !== null); }
  } catch { /* snapshot best effort */ }
};
taskStore.onChange = change => {
  broadcastSse({ kind: change.kind, at: Date.now(), payload: { ...change } });
  try { const t = taskStore.getTask(change.projectId, change.taskId); emitSync("task", t.projectId, t.id, t.revision, { title: t.title, description: t.description, spec: t.spec, acceptanceCriteria: t.acceptanceCriteria, priority: t.priority, status: t.status, reviewStatus: t.reviewStatus, deploymentStatus: t.deploymentStatus }); } catch { /* best effort */ }
};
// Reuse the existing Telegram configuration for task notifications (best effort, in addition to
// the in-app notification feed). No-op when Telegram is not configured.
const deliverNotificationToTelegram = (notification: Notification): void => {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const base = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";
  const body: Record<string, unknown> = { chat_id: chatId, text: `${notification.title}\n${notification.body}`.slice(0, 3500), disable_web_page_preview: true };
  if (process.env.TELEGRAM_SESSIONS_THREAD_ID) body.message_thread_id = Number(process.env.TELEGRAM_SESSIONS_THREAD_ID);
  void fetch(`${base}/bot${token}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
};
const notifier = new Notifier(notificationStore, knowledgeStore, deliverNotificationToTelegram);
notificationStore.onChange = change => broadcastSse({ kind: change.kind, at: Date.now(), payload: { ...change } });
taskStore.onLifecycle = (task, kind, fromStatus) => { try { notifier.fromTaskLifecycle(task, kind, fromStatus); } catch (error) { console.error("[notify]", error); } };
knowledgeStore.onChange = change => {
  broadcastSse({ kind: change.kind, at: Date.now(), payload: { ...change } });
  try { notifier.fromKnowledge(change.projectId, change.section, change.id); } catch (error) { console.error("[notify]", error); }
};
syncStore.onChange = change => broadcastSse({ kind: "sync.updated", at: Date.now(), payload: { detail: change.detail } });
function broadcastSse(event: SseEvent): void {
  if (event.kind === "session.upsert" && event.payload?.session) {
    let session = event.payload.session as unknown as SessionListItem;
    const run = session.latestRunId ? runManager.getRun(session.latestRunId) : null;
    const execution = session.latestRunId && !run?.config?.taskId ? orchestratorStore.getExecutionByRunId(session.latestRunId) : null;
    const taskId = run?.config?.taskId || execution?.taskId;
    if (taskId) session = { ...session, fromTask: true, taskId, taskExecutionAt: execution?.createdAt ?? run?.createdAt };
    event = { ...event, payload: { ...event.payload, session: { ...session, projectId: projectStore.projectForSession(session.id) } } };
  }
  const data = `event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
  const now = Date.now();
  for (const client of sseClients) {
    if (client.locals.cloudSessionExpiresAt <= now) {
      sseClients.delete(client);
      client.end();
    } else {
      if (!writeBoundedStream(client, data)) sseClients.delete(client);
    }
  }
}

const messageDb = openMessageDatabase(MESSAGE_DB_PATH);
const messageStore = new MessageStore(messageDb, (event) => broadcastSse(event));
messageStore.loadOrBackfill(runManager.getRuns(false));

let outboxProcessor: OutboxProcessor | null = null;
const messageProjector = new MessageProjector(messageStore, {
  remapSession(previousSessionId: string, nextSessionId: string, runId?: string | null): void {
    outboxProcessor?.remapSession(previousSessionId, nextSessionId, runId);
  },
  handleRunFinished(runId: string): void {
    outboxProcessor?.handleRunFinished(runId);
  },
});

outboxProcessor = new OutboxProcessor(
  runManager,
  messageStore,
  (event) => broadcastSse(event),
  (item, run) => {
    messageProjector.registerRun(run.id, item.sessionId);
  },
);

function defaultModelForRunner(runner: RunRunner): string {
  if (runner === "claude") return DEFAULT_CLAUDE_MODEL;
  if (runner === "cursor") return DEFAULT_CURSOR_MODEL;
  return DEFAULT_CODEX_MODEL;
}

function getLatestTelegramResultText(
  sessionId: string,
  runId: string,
): { text: string; kind: "assistant" | "error" | "preview" } | null {
  const page = messageStore.getMessagesPage(sessionId, null, 40);
  if (page?.messages?.length) {
    for (let index = page.messages.length - 1; index >= 0; index -= 1) {
      const message = page.messages[index];
      if (!message?.text?.trim()) continue;
      if (message.runId && message.runId !== runId && message.role !== "error") continue;
      if (message.role === "assistant" && message.kind === "message") {
        return { text: message.text, kind: "assistant" };
      }
      if (message.role === "error") {
        return { text: message.text, kind: "error" };
      }
    }
    for (let index = page.messages.length - 1; index >= 0; index -= 1) {
      const message = page.messages[index];
      if (message?.role === "assistant" && message.kind === "message" && message.text?.trim()) {
        return { text: message.text, kind: "assistant" };
      }
    }
  }

  const session = messageStore.getLocalSession(sessionId);
  if (session?.lastMessagePreview?.trim()) {
    return { text: session.lastMessagePreview, kind: "preview" };
  }
  const run = runManager.getRun(runId);
  if (run?.lastError?.trim()) return { text: run.lastError, kind: "error" };
  if (run?.summary?.trim()) return { text: run.summary, kind: "preview" };
  return null;
}

const sessionTelegramBridge = isSessionTelegramBridgeConfigured()
  ? createSessionTelegramBridge({
    rootDir,
    resolveSessionId: (run) => {
      const direct = runProjectionSessionId(run) || run.sessionId || run.threadId;
      if (direct) return direct;
      const byRun = messageStore.listLocalSessions().find((session) => session.latestRunId === run.id);
      return byRun?.id || null;
    },
    getSession: (sessionId) => messageStore.getLocalSession(sessionId),
    // Same source/order as the web sidebar default (local sessions, hide scheduled).
    listSessions: () => readSessionListItems(false).filter((session) => !session.scheduled),
    getLatestResultText: getLatestTelegramResultText,
    sendToSession: (sessionId, text) => {
      const session = messageStore.getLocalSession(sessionId);
      if (!session) return { ok: false, error: "Session not found" };
      if (!outboxProcessor) return { ok: false, error: "Message outbox is not ready" };

      const runner = session.runner || DEFAULT_RUNNER;
      const model = session.model || defaultModelForRunner(runner);
      const clientMessageId = `tg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const acceptedMessage = messageStore.acceptOutgoingMessage(sessionId, {
        clientMessageId,
        sessionId,
        text,
        runner,
        workspace: session.workspace || uiState.activeWorkspace,
        model,
        reasoningEffort: session.reasoningEffort || "high",
        sandbox: "danger-full-access",
        approvalPolicy: "never",
        planMode: false,
        askMode: false,
        attachments: [],
        skills: [],
        agents: [],
      });

      outboxProcessor.enqueue({
        sessionId,
        provisionalSession: false,
        messageId: acceptedMessage.id,
        clientMessageId,
        text,
        attachments: [],
        workspace: session.workspace || uiState.activeWorkspace,
        runner,
        model,
        reasoningEffort: session.reasoningEffort || "high",
        sandbox: "danger-full-access",
        approvalPolicy: "never",
        planMode: false,
        askMode: false,
        skills: [],
        agents: [],
      });

      broadcastSse({
        kind: "message.ack",
        at: Date.now(),
        sessionId,
        payload: {
          message: acceptedMessage as unknown as Record<string, unknown>,
          queueStatus: "accepted",
          latestRunId: session.latestRunId,
        },
      });

      return { ok: true };
    },
    rerun: (runId) => {
      const baseRun = runManager.getRun(runId);
      if (!baseRun) return { ok: false, error: "Run not found" };
      try {
        const run = runManager.startRun({
          ...baseRun.config,
          sessionId: baseRun.sessionId || undefined,
        });
        const sessionId = runProjectionSessionId(run) || baseRun.sessionId || baseRun.threadId;
        if (sessionId) {
          messageProjector.registerRun(run.id, sessionId);
          messageStore.updateSessionFromRun(run, sessionId);
        }
        return { ok: true, runId: run.id };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "Failed to rerun" };
      }
    },
    webBaseUrl: (process.env.LUMA_WEB_URL || process.env.WEB_PUBLIC_URL || `http://127.0.0.1:${WEB_PORT}`).trim() || null,
  })
  : null;

const terminalManager = new TerminalManager(() => uiState.activeWorkspace);
let latestSkillSyncResult = syncRepoSkills();
const agentScheduleManager = new AgentScheduleManager(runManager, (schedule, prompt, execution) => {
  const sessionId = `agent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const projectBinding = projectStore.ensureSession(sessionId, schedule.runConfig.projectId);
  const message = messageStore.acceptOutgoingMessage(sessionId, {
    clientMessageId: execution.id,
    sessionId,
    text: prompt,
    runner: schedule.runConfig.runner,
    workspace: schedule.runConfig.workspace,
    model: schedule.runConfig.model,
    sandbox: schedule.runConfig.sandbox,
    approvalPolicy: schedule.runConfig.approvalPolicy,
    reasoningEffort: schedule.runConfig.reasoningEffort,
    planMode: false,
    askMode: false,
    attachments: [],
    skills: schedule.runConfig.skills,
    agents: [],
  });

  try {
    const run = runManager.startRun({
      memorySessionId: projectBinding.id,
      projectId: projectBinding.projectId,
      runner: schedule.runConfig.runner,
      workspace: schedule.runConfig.workspace,
      prompt,
      model: schedule.runConfig.model,
      reasoningEffort: schedule.runConfig.reasoningEffort,
      sandbox: schedule.runConfig.sandbox,
      approvalPolicy: schedule.runConfig.approvalPolicy,
      planMode: Boolean(schedule.runConfig.planMode),
      askMode: Boolean(schedule.runConfig.askMode),
      attachments: [],
      skills: schedule.runConfig.skills,
      agents: [],
    });
    messageProjector.registerRun(run.id, sessionId);
    messageStore.updateSessionFromRun(run, sessionId);
    messageStore.bindMessageToRun(sessionId, message.id, run.id);
    messageStore.markMessageSent(sessionId, message.id);
    return { run, sessionId };
  } catch (error) {
    messageStore.markMessageFailed(sessionId, message.id, error instanceof Error ? error.message : "Failed to start scheduled run");
    throw error;
  }
});
agentScheduleManager.load();

runManager.on("sse", (event: SseEvent) => {
  broadcastSse(event);
});
runManager.on("run.lifecycle", (event: RunLifecycleEvent) => {
  if (["completed", "failed", "stopped"].includes(event.kind)) {
    // On clean completion, remove the worktree (the branch + committed work persist). On
    // failure/stop we keep it for inspection and recovery.
    if (event.kind === "completed") {
      try {
        const exec = orchestratorStore.getExecutionByRunId(event.run.id);
        if (exec?.worktreePath) {
          const repo = exec.taskId ? (() => { try { const t = taskStore.getTask(exec.projectId, exec.taskId!); return t.repositoryId ? projectStore.getRepository(exec.projectId, t.repositoryId) : null; } catch { return null; } })() : null;
          const repoPath = repo ? (exec.environment === "desktop" ? repo.desktopPath : repo.cloudPath) : "";
          if (repoPath) worktreeManager.remove(repoPath, exec.worktreePath);
        }
      } catch (error) { console.error("[orchestrator] worktree cleanup failed", error); }
    }
    try { taskOrchestrator.onRunOutcome(event.run.id, event.kind as "completed" | "failed" | "stopped", event.run.lastError ?? undefined); } catch (error) { console.error("[orchestrator] outcome handling failed", error); }
    memoryRuntime.revokeRun(event.run.id);
    taskRuntime.revokeRun(event.run.id);
    fs.rmSync(path.join(RUNNER_MCP_DIR, `${event.run.id}.json`), { force: true });
    fs.rmSync(path.join(RUNNER_MCP_DIR, `${event.run.id}.tasks.json`), { force: true });
  } else if (event.kind === "updated") {
    try { taskOrchestrator.heartbeat(event.run.id); } catch { /* best effort */ }
  }
  try {
    messageProjector.onLifecycle(event);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[luma-assistant/server] messageProjector.onLifecycle failed", error);
  }
  try {
    agentScheduleManager.onRunLifecycle(event);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[luma-assistant/server] agentScheduleManager.onRunLifecycle failed", error);
  }
  try {
    sessionTelegramBridge?.onRunLifecycle(event);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[luma-assistant/server] sessionTelegramBridge.onRunLifecycle failed", error);
  }
});
runManager.on("run.parsed", (event: RunParsedEvent) => {
  if (event.parsed.type === "thread.started" && typeof event.parsed.thread_id === "string" && event.run.config.memorySessionId) {
    try { projectStore.attachAlias(event.run.config.memorySessionId, event.parsed.thread_id); }
    catch (error) { runManager.forceStopRun(event.run.id); return; }
  }
  messageProjector.onParsed(event);
});
terminalManager.on("sse", (event: SseEvent) => {
  broadcastSse(event);
});

setInterval(() => {
  const evt: SseEvent = { kind: "heartbeat", at: Date.now() };
  broadcastSse(evt);
  runManager.sweepIdleCursorRuns();
}, 10000);

app.use("/api", createProjectRouter(projectStore, {
  sessionExists: id => Boolean(messageStore.getLocalSession(id) || loadCodexSessionTranscript(id)),
  sessionBusy: id => {
    const stable = projectStore.session(id)?.id;
    return Boolean(messageStore.getLocalSession(id)?.status === "queued") || runManager.isSessionActive(id)
      || Boolean(stable && runManager.getRuns(false).some(run => ["running", "queued"].includes(run.status) && run.config.memorySessionId === stable));
  },
}));
app.use("/api", createTaskRouter(taskStore));
app.use("/api", createKnowledgeRouter(knowledgeStore, taskStore));
app.use("/api", createSyncRouter(syncStore, SYNC_DEVICE_ID));
{
  const orch = (fn: (req: express.Request) => unknown) => (req: express.Request, res: express.Response) => {
    try { res.json({ ok: true, data: fn(req) }); } catch (error) { projectApiError(error, res); }
  };
  app.get("/api/orchestrator/config", orch(() => ({ config: taskOrchestrator.getConfig(), active: taskOrchestrator.activeExecutions() })));
  app.put("/api/orchestrator/config", orch(req => ({ config: taskOrchestrator.setConfig(req.body) })));
  app.post("/api/orchestrator/enable", orch(() => ({ config: taskOrchestrator.enable() })));
  app.post("/api/orchestrator/disable", orch(() => ({ config: taskOrchestrator.disable() })));
  app.post("/api/orchestrator/pause", orch(() => ({ config: taskOrchestrator.pause() })));
  app.post("/api/orchestrator/resume", orch(() => ({ config: taskOrchestrator.resume() })));
  app.post("/api/orchestrator/emergency-stop", orch(() => ({ config: taskOrchestrator.emergencyStop() })));
  app.post("/api/orchestrator/clear-emergency-stop", orch(() => ({ config: taskOrchestrator.clearEmergencyStop() })));
  app.post("/api/orchestrator/tick", orch(() => ({ started: taskOrchestrator.tick() })));
  app.get("/api/orchestrator/executions", orch(req => ({ executions: orchestratorStore.listExecutions({ taskId: typeof req.query.taskId === "string" ? req.query.taskId : undefined, projectId: typeof req.query.projectId === "string" ? req.query.projectId : undefined, limit: Number(req.query.limit) || 200 }) })));
  app.post("/api/projects/:projectId/tasks/:taskId/run-now", orch(req => ({ execution: taskOrchestrator.runTaskNow(req.params.projectId, req.params.taskId) })));
  app.get("/api/notifications", orch(req => ({ notifications: notificationStore.list({ projectId: typeof req.query.projectId === "string" ? req.query.projectId : undefined, status: typeof req.query.status === "string" ? req.query.status : undefined, limit: Number(req.query.limit) || undefined }), unread: notificationStore.unreadCount(typeof req.query.projectId === "string" ? req.query.projectId : undefined) })));
  app.post("/api/notifications/:id/read", orch(req => { notificationStore.markRead(req.params.id); return { ok: true }; }));
  app.post("/api/notifications/read-all", orch(req => { notificationStore.markAllRead(typeof req.body?.projectId === "string" ? req.body.projectId : undefined); return { ok: true }; }));
  app.post("/api/admin/backup", (req, res) => { projectStore.backup(path.join(dataDir, "backups")).then(file => res.json({ ok: true, data: { file } })).catch(error => projectApiError(error, res)); });
}

function apiOk<T>(data: T): ApiResponse<T> {
  return { ok: true, data };
}

function apiErr(message: string): ApiResponse<never> {
  return { ok: false, error: { message } };
}

function extractAuthToken(req: express.Request): string | null {
  const auth = req.header("authorization") || req.header("Authorization");
  if (auth && auth.startsWith("Bearer ")) {
    const token = auth.slice("Bearer ".length).trim();
    if (token) return token;
  }

  const queryToken = typeof req.query.token === "string" ? req.query.token.trim() : "";
  if (queryToken) return queryToken;

  return null;
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!AUTH_ENABLED) {
    next();
    return;
  }

  if (req.path === "/api/auth/login") {
    next();
    return;
  }

  const token = extractAuthToken(req);
  if (!token) {
    res.status(401).json(apiErr("Unauthorized"));
    return;
  }

  try {
    if (token.startsWith("luma_cloud_")) {
      const expiresAt = cloudSessions?.expiresAt(token);
      if (!expiresAt) {
        res.status(401).json(apiErr("Unauthorized"));
        return;
      }
      res.locals.cloudSessionToken = token;
      res.locals.cloudSessionExpiresAt = expiresAt;
      next();
      return;
    }
    const claims = jwt.verify(token, JWT_SECRET);
    if (typeof claims === "string" || claims.sub !== "luma-assistant-user" || claims.scope !== undefined) {
      res.status(401).json(apiErr("Unauthorized"));
      return;
    }
    next();
  } catch {
    res.status(401).json(apiErr("Unauthorized"));
  }
}

function runCodexCommandStatus(args: string[]): CodexCommandStatus {
  const command = [CODEX_PATH, ...args].join(" ");
  const result = spawnSync(CODEX_PATH, args, {
    cwd: uiState.activeWorkspace,
    encoding: "utf8",
    timeout: 15000,
  });

  const statusCode = typeof result.status === "number" ? result.status : 1;
  const errorText = result.error ? (result.error instanceof Error ? result.error.message : String(result.error)) : "";
  const stdout = (result.stdout || "").trim();
  const stderr = [result.stderr || "", errorText].filter(Boolean).join("\n").trim();

  return {
    command,
    ok: statusCode === 0,
    exitCode: statusCode,
    stdout,
    stderr,
  };
}

function extractRemainingTokens(raw: string): number | null {
  const patterns = [
    /remaining\s+tokens?\s*[:=]\s*([0-9][0-9,]*)/i,
    /tokens?\s+remaining\s*[:=]\s*([0-9][0-9,]*)/i,
    /remaining\s*[:=]\s*([0-9][0-9,]*)\s*tokens?/i,
  ];

  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (!match?.[1]) continue;
    const value = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function resolveTokenStatus(accountStatus: CodexCommandStatus): CodexTokenStatus {
  if (!accountStatus.ok) {
    return {
      source: "codex-login-status",
      remainingTokens: null,
      note: "Unable to read account status from Codex CLI.",
    };
  }

  const combined = `${accountStatus.stdout}\n${accountStatus.stderr}`.trim();
  const remainingTokens = extractRemainingTokens(combined);
  if (remainingTokens !== null) {
    return {
      source: "codex-login-status",
      remainingTokens,
      note: null,
    };
  }

  return {
    source: "codex-login-status",
    remainingTokens: null,
    note: "Codex CLI does not expose remaining tokens for this account.",
  };
}

function getWorkspaces(): WorkspaceOption[] {
  if (desktopMode) return desktopWorkspaces().map(folder => ({ id: `desktop_${folder}`, name: path.basename(folder), path: folder, source: "manual" }));
  const merged = new Map<string, WorkspaceOption>();
  for (const option of configWorkspaceOptions) merged.set(option.path, option);

  for (const manual of uiState.manualWorkspaces) {
    merged.set(manual, {
      id: `manual_${manual}`,
      name: path.basename(manual) || manual,
      path: manual,
      source: "manual",
    });
  }

  if (!merged.has(uiState.activeWorkspace)) {
    merged.set(uiState.activeWorkspace, {
      id: `active_${uiState.activeWorkspace}`,
      name: path.basename(uiState.activeWorkspace) || uiState.activeWorkspace,
      path: uiState.activeWorkspace,
      source: "manual",
    });
  }

  return [...merged.values()];
}

app.get("/api/bootstrap", (_req, res) => {
  const cursorModels = getCursorModels();
  const payload: AppBootstrap = {
    defaults: {
      runner: DEFAULT_RUNNER,
      model: DEFAULT_MODEL,
      codexModel: DEFAULT_CODEX_MODEL,
      claudeModel: DEFAULT_CLAUDE_MODEL,
      cursorModel: DEFAULT_CURSOR_MODEL,
      claudeEffortFlagSupported: claudeCliAvailable() && claudeCliSupportsEffort(CLAUDE_CODE_EXECUTABLE || "claude"),
      claudeAvailable: claudeCliAvailable(),
      cursorAvailable: cursorCliAvailable(),
      cursorModels,
      reasoningEffort: DEFAULT_REASONING_EFFORT,
      sandbox: desktopDefaultSandbox(DEFAULT_SANDBOX),
    },
    activeWorkspace: uiState.activeWorkspace,
    workspaces: getWorkspaces(),
    runs: runManager.getRuns(false).slice(0, RUN_LIST_PAGE_DEFAULT).map(slimRunForIndex),
    approvals: runManager.getApprovals(),
  };
  res.json(apiOk(payload));
});

app.get("/api/bootstrap-lite", (_req, res) => {
  const cursorModels = getCursorModels();
  const payload: AppBootstrapLite = {
    defaults: {
      runner: DEFAULT_RUNNER,
      model: DEFAULT_MODEL,
      codexModel: DEFAULT_CODEX_MODEL,
      claudeModel: DEFAULT_CLAUDE_MODEL,
      cursorModel: DEFAULT_CURSOR_MODEL,
      claudeEffortFlagSupported: claudeCliAvailable() && claudeCliSupportsEffort(CLAUDE_CODE_EXECUTABLE || "claude"),
      claudeAvailable: claudeCliAvailable(),
      cursorAvailable: cursorCliAvailable(),
      cursorModels,
      reasoningEffort: DEFAULT_REASONING_EFFORT,
      sandbox: desktopDefaultSandbox(DEFAULT_SANDBOX),
    },
    activeWorkspace: uiState.activeWorkspace,
    workspaces: getWorkspaces(),
    approvals: runManager.getApprovals(),
  };
  res.json(apiOk(payload));
});

app.get("/api/models", (_req, res) => {
  void modelCatalogService.refresh();
  res.json(apiOk(modelCatalogService.snapshot()));
});

app.post("/api/models/refresh", async (req, res) => {
  const runner = req.body?.runner;
  if (runner !== undefined && runner !== "codex" && runner !== "claude") {
    res.status(400).json(apiErr("Runner must be codex or claude."));
    return;
  }
  res.json(apiOk(await modelCatalogService.refresh(true, runner)));
});

app.get("/api/cursor/models", async (_req, res) => {
  const models = desktopMode ? await refreshDesktopCursorModels() : getCursorModels(true);
  res.json(apiOk({
    available: cursorCliAvailable(),
    executable: CURSOR_EXECUTABLE || "cursor",
    defaultModel: DEFAULT_CURSOR_MODEL,
    models,
  }));
});

app.get("/api/skills", async (req, res) => {
  try {
    const workspace = path.resolve(typeof req.query.workspace === "string" && req.query.workspace.trim() ? req.query.workspace : uiState.activeWorkspace);
    if (!fs.statSync(workspace).isDirectory()) throw new Error("Workspace does not exist");
    if (desktopMode) assertDesktopWorkspace(workspace);
    const runner = req.query.runner === "claude" ? "claude" : req.query.runner === "cursor" ? "cursor" : "codex";
    if (runner === "cursor") { res.json(apiOk({ skills: discoverSkills(workspace) })); return; }
    const catalog = await extensionService.get(runner, workspace, req.query.refresh === "1");
    res.json(apiOk({ skills: [...catalog.skills, ...catalog.apps], errors: catalog.errors, workspace }));
  } catch (error) { res.status(400).json(apiErr(error instanceof Error ? error.message : "Cannot load skills.")); }
});

app.get("/api/extensions", async (req, res) => {
  try {
    const workspace = path.resolve(typeof req.query.workspace === "string" && req.query.workspace.trim() ? req.query.workspace : uiState.activeWorkspace);
    if (!fs.statSync(workspace).isDirectory()) throw new Error("Workspace does not exist");
    if (desktopMode) assertDesktopWorkspace(workspace);
    const runner = req.query.runner === "claude" ? "claude" : "codex";
    res.json(apiOk(await extensionService.get(runner, workspace, req.query.refresh === "1", req.query.available === "1")));
  } catch (error) { res.status(400).json(apiErr(error instanceof Error ? error.message : "Cannot load extensions.")); }
});
app.post("/api/extensions/action", async (req, res) => {
  try {
    const { runner, action, id } = req.body || {};
    if (!["codex", "claude"].includes(runner) || typeof action !== "string" || typeof id !== "string") throw new Error("Invalid extension action");
    const workspace = path.resolve(typeof req.body.workspace === "string" && req.body.workspace.trim() ? req.body.workspace : uiState.activeWorkspace);
    if (desktopMode) {
      assertDesktopWorkspace(workspace);
      if (action === "install-skill" || action === "marketplace-add" && path.isAbsolute(id)) assertDesktopWorkspace(id);
    }
    res.json(apiOk(await extensionService.action(runner, workspace, action, id) || {}));
  } catch (error) { res.status(400).json(apiErr(error instanceof Error ? error.message : "Extension action failed.")); }
});
app.get("/api/extension-requests", (_req, res) => res.json(apiOk({ requests: nativeRequests.list() })));
app.post("/api/extension-requests/:id", (req, res) => {
  const answers: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(req.body?.answers || {})) if (Array.isArray(value) && value.every(v => typeof v === "string")) answers[key] = value;
  if (!nativeRequests.answer(req.params.id, req.body?.accept === true, answers)) { res.status(404).json(apiErr("This request is no longer waiting.")); return; }
  res.json(apiOk({}));
});

app.get("/api/agents", (_req, res) => {
  latestSkillSyncResult = syncRepoSkills();
  const payload: AgentListResponse = {
    agents: publicAgents(),
    skillSync: latestSkillSyncResult,
  };
  res.json(apiOk(payload));
});

app.post("/api/agents/reload", (_req, res) => {
  latestSkillSyncResult = syncRepoSkills();
  const schedules = agentScheduleManager.list();
  const payload: AgentScheduleListResponse = {
    agents: publicAgents(),
    schedules: schedules.schedules,
    upcoming: schedules.upcoming,
    executions: schedules.executions,
    skillSync: latestSkillSyncResult,
  };
  res.json(apiOk(payload));
});

app.get("/api/agent-schedules", (_req, res) => {
  const schedules = agentScheduleManager.list();
  const payload: AgentScheduleListResponse = {
    agents: publicAgents(),
    schedules: schedules.schedules,
    upcoming: schedules.upcoming,
    executions: schedules.executions,
    skillSync: latestSkillSyncResult,
  };
  res.json(apiOk(payload));
});

app.post("/api/agent-schedules", async (req, res) => {
  const parsed = createAgentScheduleSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json(apiErr(parsed.error.issues[0]?.message || "Invalid schedule payload"));
    return;
  }

  const workspace = path.resolve(parsed.data.workspace || uiState.activeWorkspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    res.status(400).json(apiErr("Workspace does not exist"));
    return;
  }

  let selectedSkills: SelectedSkillRef[] = [];
  try {
    if (parsed.data.runner !== "cursor") await extensionService.get(parsed.data.runner, workspace);
    selectedSkills = resolveSelectedSkills(workspace, parsed.data.skills, parsed.data.runner).map((skill) => ({
      id: skill.item.id,
      path: skill.item.path,
    }));
  } catch (error) {
    if (error instanceof SkillResolutionError) {
      res.status(400).json(apiErr(error.message));
      return;
    }
    res.status(500).json(apiErr(error instanceof Error ? error.message : "Failed to resolve selected skills"));
    return;
  }

  try {
    const schedule = agentScheduleManager.create({
      projectId: parsed.data.projectId,
      agentId: parsed.data.agentId,
      hour: parsed.data.hour,
      minute: parsed.data.minute,
      runner: parsed.data.runner,
      workspace,
      model: parsed.data.model,
      reasoningEffort: parsed.data.reasoningEffort,
      sandbox: parsed.data.sandbox,
      approvalPolicy: parsed.data.approvalPolicy,
      skills: selectedSkills,
    });
    res.json(apiOk({ schedule }));
  } catch (error) {
    res.status(400).json(apiErr(error instanceof Error ? error.message : "Failed to create schedule"));
  }
});

app.patch("/api/agent-schedules/:id", (req, res) => {
  const parsed = updateAgentScheduleSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json(apiErr(parsed.error.issues[0]?.message || "Invalid schedule payload"));
    return;
  }

  const schedule = agentScheduleManager.update(req.params.id, parsed.data);
  if (!schedule) {
    res.status(404).json(apiErr("Schedule not found"));
    return;
  }
  res.json(apiOk({ schedule }));
});

app.delete("/api/agent-schedules/:id", (req, res) => {
  const deleted = agentScheduleManager.delete(req.params.id);
  if (!deleted) {
    res.status(404).json(apiErr("Schedule not found"));
    return;
  }
  res.json(apiOk({ deleted: true }));
});

app.post("/api/agent-schedules/:id/run-now", (req, res) => {
  const execution = agentScheduleManager.runNow(req.params.id);
  if (!execution) {
    res.status(404).json(apiErr("Schedule not found"));
    return;
  }
  res.json(apiOk({ execution }));
});

app.get("/api/workspaces", (_req, res) => {
  res.json(apiOk({ activeWorkspace: uiState.activeWorkspace, workspaces: getWorkspaces() }));
});

app.get("/api/system/mcp-status", (_req, res) => {
  const payload: CodexMcpStatusResponse = {
    at: Date.now(),
    mcp: runCodexCommandStatus(["mcp", "list"]),
  };
  res.json(apiOk(payload));
});

app.get("/api/system/account-status", (_req, res) => {
  const account = runCodexCommandStatus(["login", "status"]);
  const payload: CodexAccountStatusResponse = {
    at: Date.now(),
    account,
    tokenStatus: resolveTokenStatus(account),
  };
  res.json(apiOk(payload));
});

app.get("/api/system/status", (_req, res) => {
  const account = runCodexCommandStatus(["login", "status"]);
  const payload: CodexSystemStatusResponse = {
    at: Date.now(),
    account,
    mcp: runCodexCommandStatus(["mcp", "list"]),
    tokenStatus: resolveTokenStatus(account),
  };
  res.json(apiOk(payload));
});

function claudeAuthStatus(): { loggedIn: boolean; configDirectory: string } {
  const env = buildClaudeEnvironment("read-only");
  const configDirectory = env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(dataDir, "claude-home");
  try {
    const result = spawnSync(CLAUDE_CODE_EXECUTABLE || "claude", ["auth", "status"], { env, encoding: "utf8", timeout: 10_000 });
    const out = (result.stdout || "").trim();
    try {
      const parsed = JSON.parse(out) as { loggedIn?: unknown; configDirectory?: unknown };
      if (typeof parsed.loggedIn === "boolean") {
        return { loggedIn: parsed.loggedIn, configDirectory: typeof parsed.configDirectory === "string" ? parsed.configDirectory : configDirectory };
      }
    } catch { /* non-JSON output; fall through to a text match */ }
    const combined = `${result.stdout || ""}\n${result.stderr || ""}`;
    return { loggedIn: /"loggedIn"\s*:\s*true/i.test(combined) || /\blogged in\b/i.test(combined), configDirectory };
  } catch {
    return { loggedIn: false, configDirectory };
  }
}

function claudeLoginCommand(): string {
  const env = buildClaudeEnvironment("read-only");
  const dir = env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(dataDir, "claude-home");
  const exe = CLAUDE_CODE_EXECUTABLE || "claude";
  // Long-lived (non-rotating) token so the app's profile stops logging out.
  return `CLAUDE_CONFIG_DIR='${dir}' '${exe}' setup-token`;
}

app.get("/api/system/claude-auth-status", (_req, res) => {
  res.json(apiOk({ at: Date.now(), ...claudeAuthStatus() }));
});

app.post("/api/system/claude-login", (_req, res) => {
  const command = claudeLoginCommand();
  // On the desktop app (server runs on the user's Mac) open Terminal and run the login
  // for them; otherwise return the command so they can run it in their own terminal.
  if (desktopMode && process.platform === "darwin") {
    try {
      const script = `tell application "Terminal"\nactivate\ndo script "${command.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"\nend tell`;
      spawnSync("/usr/bin/osascript", ["-e", script], { timeout: 5_000 });
      res.json(apiOk({ opened: true, command }));
      return;
    } catch { /* fall back to returning the command for manual use */ }
  }
  res.json(apiOk({ opened: false, command }));
});

app.post("/api/workspaces/active", (req, res) => {
  const parsed = setWorkspaceSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json(apiErr(parsed.error.issues[0]?.message || "Invalid workspace payload"));
    return;
  }

  const workspace = path.resolve(parsed.data.workspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    res.status(400).json(apiErr("Workspace does not exist or is not a directory"));
    return;
  }

  uiState = {
    ...uiState,
    activeWorkspace: workspace,
    manualWorkspaces: parsed.data.persist
      ? Array.from(new Set([...uiState.manualWorkspaces, workspace]))
      : uiState.manualWorkspaces,
  };
  persistUiState(uiState);

  res.json(apiOk({ activeWorkspace: workspace, workspaces: getWorkspaces() }));
});

app.get("/api/runs", (req, res) => {
  const limit = clampListLimit(req.query.limit, RUN_LIST_PAGE_DEFAULT, RUN_LIST_PAGE_MAX);
  const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;
  const all = runManager.getRuns(false).map(slimRunForIndex);
  const payload = sliceRunListItems(all, limit, cursor);
  res.json(apiOk({
    runs: payload.items,
    nextCursor: payload.nextCursor,
    approvals: runManager.getApprovals(),
  }));
});

app.get("/api/sessions/list", (req, res) => {
  const limit = clampListLimit(req.query.limit, req.query.grouped === "1" ? 10 : SESSION_LIST_PAGE_DEFAULT, SESSION_LIST_PAGE_MAX);
  const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;
  const includeHistory = req.query.includeHistory === "1" || req.query.includeHistory === "true";
  const startedAt = Date.now();
  const requestedProject = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
  const grouped = req.query.grouped === "1";
  const compact = grouped || req.query.latestTaskSessions === "1";
  let sessionItems = readSessionListItems(includeHistory);
  if (compact) sessionItems = latestTaskSessions(sessionItems).filter(item => includeHistory || !item.scheduled);
  const filtered = requestedProject === undefined ? sessionItems : sessionItems.filter(item => requestedProject === "inbox" ? !item.projectId : item.projectId === requestedProject);
  let payload: { items: SessionListItem[]; nextCursor: string | null; projectCursors?: Record<string, string | null> };
  try { payload = grouped ? projectSessionPages(filtered, limit) : compact ? sessionPage(filtered, limit, cursor) : sliceRunListItems(filtered, limit, cursor); }
  catch { res.status(400).json(apiErr("Invalid session cursor.")); return; }
  const response: SessionListResponse = {
    projectCursors: payload.projectCursors,
    items: payload.items,
    nextCursor: payload.nextCursor,
    approvals: runManager.getApprovals(),
  };
  if (process.env.MESSAGE_PERF_LOG === "1") {
    // eslint-disable-next-line no-console
    console.log(`[luma-assistant/message-perf] sessions.list durationMs=${Date.now() - startedAt} payloadBytes=${Buffer.byteLength(JSON.stringify(response))}`);
  }
  res.json(apiOk(response));
});

app.post("/api/sessions/repair", (_req, res) => {
  const result = repairSessionIndexFromRuns();
  res.json(apiOk(result));
});

app.get("/api/runs/list", (req, res) => {
  const limit = clampListLimit(req.query.limit);
  const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;
  const includeHistory = req.query.includeHistory === "1" || req.query.includeHistory === "true";
  const payload = sliceRunListItems(readRunListItems(includeHistory), limit, cursor);
  res.json(apiOk({ ...payload, approvals: runManager.getApprovals() }));
});

app.post("/api/attachments", express.raw({ limit: ATTACHMENT_MAX_BYTES, type: () => true }), (req, res) => {
  const workspaceRaw = typeof req.query.workspace === "string" && req.query.workspace.trim()
    ? req.query.workspace
    : uiState.activeWorkspace;
  const workspace = path.resolve(workspaceRaw);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    res.status(400).json(apiErr("Workspace does not exist"));
    return;
  }

  const rawNameHeader = req.header("x-attachment-name") || "";
  let decodedName = rawNameHeader;
  try {
    decodedName = decodeURIComponent(rawNameHeader);
  } catch {
    decodedName = rawNameHeader;
  }

  const displayName = path.basename(decodedName || "").trim() || "attachment";
  const mimeType = normalizeMimeType(req.header("x-attachment-content-type") || req.header("content-type") || undefined);
  const kind = classifyAttachment(displayName, mimeType);

  const body = Buffer.isBuffer(req.body) ? req.body : null;
  if (!body || body.byteLength === 0) {
    res.status(400).json(apiErr("Attachment body is required"));
    return;
  }

  const attachmentId = `attachment_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const relativePath = createStoredAttachmentRelativePath(workspace, attachmentId, displayName);
  const absolutePath = resolveStoredAttachmentPath(workspace, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, body);

  const attachment: AttachmentRef = {
    id: attachmentId,
    name: displayName,
    mimeType,
    size: body.byteLength,
    kind,
    relativePath,
    uploadedAt: Date.now(),
  };

  res.json(apiOk({ attachment }));
});

app.post("/api/attachments/content", (req, res) => {
  const parsed = attachmentRefSchema.safeParse(req.body?.attachment);
  if (!parsed.success || parsed.data.kind !== "image") {
    res.status(400).json(apiErr("A valid image attachment is required."));
    return;
  }

  const attachment = parsed.data;
  const storage = attachment.storage || "workspace";
  try {
    const absolutePath = storage === "luma"
      ? resolveStoredSessionImagePath(attachment.relativePath)
      : resolveStoredAttachmentPath(path.resolve(String(req.body?.workspace || uiState.activeWorkspace)), attachment.relativePath);
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
      res.status(404).json(apiErr("Image attachment not found."));
      return;
    }
    const buffer = fs.readFileSync(absolutePath);
    const mimeType = storage === "luma"
      ? validateImageGuardrails(buffer).mimeType
      : imageMimeFromBuffer(buffer);
    if (!mimeType) {
      res.status(400).json(apiErr("Unsupported image type. Use PNG, JPEG, WebP, or GIF."));
      return;
    }
    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Length", String(buffer.byteLength));
    res.setHeader("Cache-Control", "private, max-age=300");
    if (req.body?.download === true) {
      res.setHeader("Content-Disposition", `attachment; filename="${sanitizeAttachmentName(attachment.name)}"`);
    }
    res.end(buffer);
  } catch (error) {
    res.status(400).json(apiErr(error instanceof Error ? error.message : "Unable to read image attachment."));
  }
});

app.post("/api/session-images", (req, res) => {
  const body = isRecord(req.body) ? req.body : {};
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  const dataBase64 = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
  const requestedName = typeof body.name === "string" ? body.name.trim() : "image";
  const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 4000) : "";
  const alt = typeof body.alt === "string" ? body.alt.trim().slice(0, 500) : "";
  if (!sessionId) {
    res.status(400).json(apiErr("sessionId is required."));
    return;
  }
  const localSession = messageStore.getLocalSession(sessionId);
  if (!localSession) {
    res.status(404).json(apiErr("Session not found."));
    return;
  }
  if (!dataBase64) {
    res.status(400).json(apiErr("dataBase64 is required."));
    return;
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(dataBase64, "base64");
  } catch {
    res.status(400).json(apiErr("Invalid base64 image data."));
    return;
  }

  try {
    const metadata = validateImageGuardrails(buffer);
    const extension = metadata.mimeType === "image/jpeg" ? ".jpg" : `.${metadata.mimeType.split("/")[1] || "png"}`;
    const displayName = sanitizeAttachmentName(requestedName || `image${extension}`);
    const nameWithExtension = path.extname(displayName) ? displayName : `${displayName}${extension}`;
    const attachmentId = `image_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const relativePath = createStoredSessionImageRelativePath(attachmentId, nameWithExtension);
    const absolutePath = resolveStoredSessionImagePath(relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, buffer);

    const attachment: AttachmentRef = {
      id: attachmentId,
      name: nameWithExtension,
      mimeType: metadata.mimeType,
      size: buffer.byteLength,
      kind: "image",
      relativePath,
      uploadedAt: Date.now(),
      storage: "luma",
      width: metadata.width,
      height: metadata.height,
      alt: alt || caption || nameWithExtension,
    };
    const createdAt = Date.now();
    const message = messageStore.upsertGeneratedMessage(sessionId, {
      id: `image_msg_${createdAt}_${Math.random().toString(36).slice(2, 8)}`,
      clientMessageId: null,
      runId: null,
      role: "assistant",
      kind: "message",
      title: "Assistant",
      text: caption || `Image: ${nameWithExtension}`,
      createdAt,
      deliveryStatus: "sent",
      attachments: [attachment],
    });
    res.json(apiOk({ sessionId, attachment, message }));
  } catch (error) {
    res.status(400).json(apiErr(error instanceof Error ? error.message : "Unable to publish image."));
  }
});

app.post("/api/messages/send", handleSendMessage);

async function handleSendMessage(req: express.Request, res: express.Response): Promise<void> {
  const parsed = sendMessageSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json(apiErr(parsed.error.issues[0]?.message || "Invalid message payload"));
    return;
  }

  const requestedSession = parsed.data.sessionId?.trim();
  const existingMessage = messageDb.getMessageByClientId(parsed.data.clientMessageId);
  if (existingMessage) {
    const binding = projectStore.session(existingMessage.sessionId);
    const sameSession = !requestedSession || requestedSession === existingMessage.sessionId
      || Boolean(binding && projectStore.session(requestedSession)?.id === binding.id);
    if (!sameSession || existingMessage.text !== parsed.data.text) {
      res.status(409).json(apiErr("This message ID is already in use."));
      return;
    }
    res.json(apiOk<SendMessageAccepted>({
      sessionId: existingMessage.sessionId,
      message: existingMessage,
      queueStatus: "accepted",
      latestRunId: messageStore.getLocalSession(existingMessage.sessionId)?.latestRunId || null,
    }));
    return;
  }

  const workspace = path.resolve(parsed.data.workspace || uiState.activeWorkspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    res.status(400).json(apiErr("Workspace does not exist"));
    return;
  }

  let selectedSkills: SelectedSkillRef[] = [];
  let selectedAgents: SelectedAgentRef[] = [];
  try {
    if (parsed.data.runner !== "cursor") await extensionService.get(parsed.data.runner, workspace);
    selectedSkills = resolveSelectedSkills(workspace, parsed.data.skills, parsed.data.runner).map((skill) => ({
      id: skill.item.id,
      path: skill.item.path,
    }));
    selectedAgents = resolveSelectedAgents(parsed.data.agents).map((agent) => ({
      id: agent.item.id,
      path: agent.item.path,
    }));
  } catch (error) {
    if (error instanceof SkillResolutionError) {
      res.status(400).json(apiErr(error.message));
      return;
    }
    if (error instanceof AgentResolutionError) {
      res.status(400).json(apiErr(error.message));
      return;
    }
    res.status(500).json(apiErr(error instanceof Error ? error.message : "Failed to resolve selected context"));
    return;
  }

  const startedAt = Date.now();
  const sessionId = requestedSession || `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const provisionalSession = !requestedSession;
  let projectBinding: { id: string; projectId: string | null };
  try { projectBinding = projectStore.ensureSession(sessionId, parsed.data.projectId); }
  catch (error) { projectApiError(error, res); return; }
  const acceptedMessage = messageStore.acceptOutgoingMessage(sessionId, {
    ...parsed.data,
    workspace,
    runner: parsed.data.runner,
    skills: selectedSkills,
    agents: selectedAgents,
  });

  outboxProcessor?.enqueue({
    projectId: projectBinding.projectId,
    sessionId,
    provisionalSession,
    messageId: acceptedMessage.id,
    clientMessageId: parsed.data.clientMessageId,
    text: parsed.data.text,
    attachments: normalizeAttachmentRefs(parsed.data.attachments),
    workspace,
    runner: parsed.data.runner,
    model: parsed.data.model,
    reasoningEffort: parsed.data.reasoningEffort,
    sandbox: parsed.data.sandbox,
    approvalPolicy: parsed.data.approvalPolicy,
    planMode: parsed.data.planMode,
    askMode: Boolean(parsed.data.askMode),
    skills: selectedSkills,
    agents: selectedAgents,
  });

  const response: SendMessageAccepted = {
    sessionId,
    message: acceptedMessage,
    queueStatus: "accepted",
    latestRunId: messageStore.getLocalSession(sessionId)?.latestRunId || null,
  };

  broadcastSse({
    kind: "message.ack",
    at: Date.now(),
    sessionId,
    payload: {
      message: acceptedMessage as unknown as Record<string, unknown>,
      queueStatus: response.queueStatus,
      latestRunId: response.latestRunId,
    },
  });

  if (process.env.MESSAGE_PERF_LOG === "1") {
    // eslint-disable-next-line no-console
    console.log(`[luma-assistant/message-perf] messages.send ackMs=${Date.now() - startedAt}`);
  }

  res.json(apiOk(response));
}

if (desktopMode && process.env.LUMA_DESKTOP_REMOTE_SECRET) {
  app.post("/api/remote/internal", (req, res) => {
    if (req.headers["x-luma-remote-secret"] !== process.env.LUMA_DESKTOP_REMOTE_SECRET) {
      res.status(403).json(apiErr("Remote bridge access denied."));
      return;
    }
    const parsed = remoteCommandSchema.safeParse(req.body?.command);
    if (!parsed.success || !Array.isArray(req.body?.folders)) {
      res.status(400).json(apiErr("Invalid remote session request."));
      return;
    }
    const selectedFolders: unknown[] = req.body.folders;
    const approved = desktopWorkspaces().filter(folder => selectedFolders.includes(folder));
    const checkedWorkspaces = new Map<string, boolean>();
    const canShare = (workspace: string) => {
      const cached = checkedWorkspaces.get(workspace);
      if (cached !== undefined) return cached;
      let allowed = false;
      try {
        // Compare against the canonical folder the user actually shared.
        const real = fs.realpathSync(workspace);
        allowed = approved.some(folder => inside(folder, real));
      } catch { /* A missing workspace cannot be shared. */ }
      checkedWorkspaces.set(workspace, allowed);
      return allowed;
    };
    const command = parsed.data;
    const canControl = req.body.canControl === true;
    if (command.kind === "sessions") {
      const items = readSessionListItems(false).filter(item => !item.historyOnly && canShare(item.workspace));
      const page = sliceRunListItems(items, 60, command.cursor ?? null);
      const projects = new Map(projectStore.listProjects().map(project => [project.id, project.name]));
      res.json(apiOk({
        nextCursor: page.nextCursor,
        items: page.items.map(item => ({
          id: item.id,
          title: item.title,
          projectName: item.projectId ? projects.get(item.projectId) ?? null : null,
          runner: item.runner,
          status: item.status,
          latestRunId: item.latestRunId,
          canSend: Boolean(item.latestRunId) && !isProvisionalRemoteSession(item.id),
        })),
      }));
      return;
    }

    const session = messageStore.getLocalSession(command.sessionId);
    if (!session || session.historyOnly || !canShare(session.workspace)) {
      res.status(404).json(apiErr("This session is unavailable or its folder is no longer shared."));
      return;
    }
    if (command.kind === "messages") {
      const page = messageStore.getMessagesPage(session.id, command.before ?? null, 24);
      if (!page) {
        res.status(404).json(apiErr("Session messages not found."));
        return;
      }
      res.json(apiOk({
        nextCursor: page.nextCursor,
        messages: page.messages.filter(message => message.role !== "tool").map(message => ({
          id: message.id,
          role: message.role,
          text: message.text.length > 12_000 ? `${message.text.slice(0, 11_999)}…` : message.text,
          deliveryStatus: message.deliveryStatus,
        })),
      }));
      return;
    }

    if (!canControl) {
      res.status(403).json(apiErr("This Mac allows viewing only."));
      return;
    }
    const run = session.latestRunId && runManager.getRun(session.latestRunId);
    if (!run || !canShare(run.config.workspace) || run.archivedAt !== null || runSessionId(run) !== session.id) {
      res.status(409).json(apiErr("This session is not ready for remote control."));
      return;
    }
    if (command.kind === "stop") {
      if (command.runId !== run.id || !runManager.stopRun(run.id)) {
        res.status(409).json(apiErr("This run is no longer active."));
        return;
      }
      res.json(apiOk({ stopped: true }));
      return;
    }
    if (isProvisionalRemoteSession(session.id)) {
      res.status(409).json(apiErr("Wait for this session to finish starting, then try again."));
      return;
    }
    if (run.config.sandbox !== "read-only" && run.config.sandbox !== "workspace-write") {
      res.status(403).json(apiErr("Continue this session in Luma Desktop. To send remotely, first run it with workspace-write or read-only on the Mac."));
      return;
    }
    try { assertDesktopRunnerAvailable(run.config.runner); }
    catch (error) {
      res.status(403).json(apiErr(error instanceof Error ? error.message : "The runner is unavailable."));
      return;
    }
    req.body = {
      sessionId: session.id,
      clientMessageId: command.clientMessageId,
      text: command.text,
      workspace: run.config.workspace,
      runner: run.config.runner,
      model: run.config.model,
      reasoningEffort: run.config.reasoningEffort,
      sandbox: run.config.sandbox,
      approvalPolicy: run.config.approvalPolicy,
      planMode: run.config.planMode,
      askMode: run.config.askMode,
    } satisfies Partial<SendMessageInput>;
    handleSendMessage(req, res);
  });
}

function isProvisionalRemoteSession(sessionId: string): boolean {
  return sessionId.startsWith("local_");
}

app.post("/api/messages/:messageId/retry", (req, res) => {
  const retried = outboxProcessor?.retryFailedMessage(req.params.messageId);
  if (!retried) {
    res.status(404).json(apiErr("Failed message not found or is not retryable"));
    return;
  }

  res.json(apiOk({ messageId: retried.messageId, sessionId: retried.sessionId, queued: true }));
});

app.post("/api/runs/start", async (req, res) => {
  const parsed = startRunSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json(apiErr(parsed.error.issues[0]?.message || "Invalid run payload"));
    return;
  }

  const workspace = path.resolve(parsed.data.workspace || uiState.activeWorkspace);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    res.status(400).json(apiErr("Workspace does not exist"));
    return;
  }

  try {
    if (parsed.data.runner !== "cursor") await extensionService.get(parsed.data.runner, workspace);
    const run = runManager.startRun({
      projectId: parsed.data.projectId,
      runner: parsed.data.runner,
      workspace,
      prompt: parsed.data.prompt,
      model: parsed.data.model,
      reasoningEffort: parsed.data.reasoningEffort,
      sandbox: parsed.data.sandbox,
      approvalPolicy: parsed.data.approvalPolicy,
      planMode: parsed.data.planMode,
      askMode: Boolean(parsed.data.askMode),
      sessionId: parsed.data.sessionId,
      attachments: parsed.data.attachments,
      skills: parsed.data.skills,
      agents: parsed.data.agents,
    });

    res.json(apiOk({ run }));
  } catch (error) {
    res.status(error instanceof SkillResolutionError || error instanceof AgentResolutionError ? 400 : 409).json(apiErr(error instanceof Error ? error.message : "Failed to start run"));
  }
});

app.post("/api/runs/:runId/stop", (req, res) => {
  const { runId } = req.params;
  const ok = runManager.stopRun(runId);
  if (!ok) {
    res.status(404).json(apiErr("Run is not active"));
    return;
  }
  res.json(apiOk({ stopped: true }));
});

app.post("/api/runs/:runId/rerun", (req, res) => {
  const { runId } = req.params;
  const baseRun = runManager.getRun(runId);
  if (!baseRun) {
    res.status(404).json(apiErr("Run not found"));
    return;
  }

  const parsed = rerunSchema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json(apiErr(parsed.error.issues[0]?.message || "Invalid rerun payload"));
    return;
  }

  try {
    const run = runManager.startRun({
      ...baseRun.config,
      sandbox: parsed.data.sandbox || baseRun.config.sandbox,
      approvalPolicy: parsed.data.approvalPolicy || baseRun.config.approvalPolicy,
      sessionId: baseRun.sessionId || undefined,
    });

    const approvalId = typeof req.body?.approvalId === "string" ? req.body.approvalId : null;
    if (approvalId) runManager.acceptApproval(approvalId);

    res.json(apiOk({ run }));
  } catch (error) {
    res.status(error instanceof SkillResolutionError || error instanceof AgentResolutionError ? 400 : 409).json(apiErr(error instanceof Error ? error.message : "Failed to rerun"));
  }
});

app.post("/api/runs/:runId/approval/:approvalId/accept", (req, res) => {
  const parsedPolicy = approvalPolicySchema.safeParse(req.body?.approvalPolicy ?? "never");
  if (!parsedPolicy.success) {
    res.status(400).json(apiErr("Invalid approval policy"));
    return;
  }

  const approval = runManager.acceptApproval(req.params.approvalId);
  if (!approval) {
    res.status(404).json(apiErr("Approval item not found"));
    return;
  }

  const baseRun = runManager.getRun(req.params.runId);
  if (!baseRun) {
    res.status(404).json(apiErr("Run not found"));
    return;
  }

  if (approval.kind === "claude_permission") {
    res.json(apiOk({ run: baseRun, approval }));
    return;
  }

  try {
    const run = runManager.startRun({
      ...baseRun.config,
      sandbox: approval.suggestedSandbox,
      approvalPolicy: parsedPolicy.data,
      sessionId: baseRun.sessionId || undefined,
    });
    res.json(apiOk({ run, approval }));
  } catch (error) {
    res.status(error instanceof SkillResolutionError || error instanceof AgentResolutionError ? 400 : 409).json(apiErr(error instanceof Error ? error.message : "Failed to run escalation"));
  }
});

app.get("/api/runs/:runId", (req, res) => {
  const run = runManager.getRun(req.params.runId);
  if (!run) {
    res.status(404).json(apiErr("Run not found"));
    return;
  }

  const approvals = runManager.getApprovals().filter((item) => item.runId === run.id);
  // Detail view may need events; load from disk without permanently caching on the index entry.
  res.json(apiOk({ run: runWithEvents(run), approvals }));
});

app.get("/api/runs/:runId/messages", (req, res) => {
  const before = typeof req.query.before === "string" ? req.query.before : null;
  const payload = loadPaginatedRunMessages(req.params.runId, before);
  if (!payload) {
    res.status(404).json(apiErr("Run messages not found"));
    return;
  }
  res.json(apiOk({ runId: req.params.runId, ...payload }));
});

app.get("/api/sessions/:sessionId/token-usage", (req, res) => {
  const payload: SessionTokenUsageResponse = {
    usage: runManager.getSessionTokenUsage(req.params.sessionId),
  };
  res.json(apiOk(payload));
});

app.get("/api/sessions/:sessionId/messages", (req, res) => {
  const limit = clampListLimit(req.query.limit, SESSION_MESSAGE_PAGE_SIZE, SESSION_MESSAGE_PAGE_SIZE);
  const before = typeof req.query.before === "string" ? req.query.before : null;
  const startedAt = Date.now();
  const payload = messageStore.getMessagesPage(req.params.sessionId, before, limit);
  if (payload) {
    if (process.env.MESSAGE_PERF_LOG === "1") {
      // eslint-disable-next-line no-console
      console.log(`[luma-assistant/message-perf] sessions.messages durationMs=${Date.now() - startedAt} payloadBytes=${Buffer.byteLength(JSON.stringify(payload))}`);
    }
    res.json(apiOk(payload));
    return;
  }

  const transcript = loadCodexSessionTranscript(req.params.sessionId);
  if (!transcript) {
    res.status(404).json(apiErr("Session messages not found"));
    return;
  }

  const historyMessages = transcriptToChatMessages(req.params.sessionId, transcript);
  const { start, end: safeEnd } = resolveCountedPageWindow(
    historyMessages,
    before,
    limit,
    (message) => message.kind !== "tool" && message.role !== "tool",
  );
  const response: SessionMessagesResponse = {
    sessionId: req.params.sessionId,
    messages: historyMessages.slice(start, safeEnd),
    nextCursor: start > 0 ? encodeCursor(start) : null,
    latestRunId: null,
  };
  if (process.env.MESSAGE_PERF_LOG === "1") {
    // eslint-disable-next-line no-console
    console.log(`[luma-assistant/message-perf] sessions.messages durationMs=${Date.now() - startedAt} payloadBytes=${Buffer.byteLength(JSON.stringify(response))}`);
  }
  res.json(apiOk(response));
});

app.patch("/api/sessions/:sessionId", (req, res) => {
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!title || title.length > 200) { res.status(400).json(apiErr("Session name must contain 1–200 characters.")); return; }
  if (!messageStore.getLocalSession(req.params.sessionId)) { res.status(404).json(apiErr("Session not found")); return; }
  const session = messageStore.setTitle(req.params.sessionId, title);
  res.json(apiOk({ session }));
});

app.post("/api/sessions/:sessionId/archive", (req, res) => {
  try {
    const result = runManager.archiveSession(req.params.sessionId);
    if (!result) {
      res.status(404).json(apiErr("Session not found"));
      return;
    }
    messageStore.removeSession(req.params.sessionId);
    outboxProcessor?.removeSession(req.params.sessionId);
    terminalManager.removeSession(req.params.sessionId);
    res.json(apiOk({ sessionId: req.params.sessionId, archivedRuns: result.archivedRuns }));
  } catch (error) {
    res.status(409).json(apiErr(error instanceof Error ? error.message : "Failed to archive session"));
  }
});

app.delete("/api/sessions/:sessionId", (req, res) => {
  try {
    const result = runManager.deleteSession(req.params.sessionId);
    if (!result) {
      const localSession = messageStore.getLocalSession(req.params.sessionId);
      if (!localSession || localSession.historyOnly) {
        res.status(404).json(apiErr("Session not found"));
        return;
      }

      messageStore.removeSession(req.params.sessionId);
      outboxProcessor?.removeSession(req.params.sessionId);
      terminalManager.removeSession(req.params.sessionId);
      res.json(apiOk({ sessionId: req.params.sessionId, removedRuns: 0, removedApprovals: 0 }));
      return;
    }
    messageStore.removeSession(req.params.sessionId);
    outboxProcessor?.removeSession(req.params.sessionId);
    terminalManager.removeSession(req.params.sessionId);
    res.json(apiOk({ sessionId: req.params.sessionId, ...result }));
  } catch (error) {
    res.status(409).json(apiErr(error instanceof Error ? error.message : "Failed to delete session"));
  }
});

app.get("/api/terminals/:sessionId", (req, res) => {
  const terminal = terminalManager.getSession(req.params.sessionId);
  res.json(apiOk({ terminal }));
});

app.post("/api/terminals/:sessionId/start", (req, res) => {
  const workspaceRaw = typeof req.body?.workspace === "string" && req.body.workspace.trim()
    ? req.body.workspace
    : uiState.activeWorkspace;
  const workspace = path.resolve(workspaceRaw);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    res.status(400).json(apiErr("Workspace does not exist"));
    return;
  }

  try {
    const localSession = desktopMode ? messageStore.getLocalSession(req.params.sessionId) : null;
    const latestRun = localSession?.latestRunId ? runManager.getRun(localSession.latestRunId) : null;
    if (desktopMode && localSession && assertDesktopWorkspace(localSession.workspace) !== assertDesktopWorkspace(workspace)) {
      throw new Error("The terminal must use its session's folder.");
    }
    const terminal = terminalManager.startSession(req.params.sessionId, workspace, latestRun?.config.sandbox);
    res.json(apiOk({ terminal }));
  } catch (error) {
    res.status(409).json(apiErr(error instanceof Error ? error.message : "Failed to start terminal"));
  }
});

app.post("/api/terminals/:sessionId/stop", (req, res) => {
  const terminal = terminalManager.stopSession(req.params.sessionId);
  if (!terminal) {
    res.status(404).json(apiErr("Terminal session not found"));
    return;
  }
  res.json(apiOk({ terminal }));
});

app.post("/api/terminals/:sessionId/interrupt", (req, res) => {
  const terminal = terminalManager.interruptSession(req.params.sessionId);
  if (!terminal) {
    res.status(404).json(apiErr("Terminal session not found"));
    return;
  }
  res.json(apiOk({ terminal }));
});

app.post("/api/terminals/:sessionId/input", (req, res) => {
  const input = typeof req.body?.input === "string" ? req.body.input : "";
  if (!input) {
    res.status(400).json(apiErr("Input is required"));
    return;
  }

  const accepted = terminalManager.writeInput(req.params.sessionId, input);
  if (!accepted) {
    res.status(404).json(apiErr("Terminal is not running for this session"));
    return;
  }

  res.json(apiOk({ accepted: true }));
});

app.get("/api/sessions/history", (_req, res) => {
  const codex = loadCodexSessionHistory(0);
  const localBySession = new Map<string, { latest: RunRecord; firstPrompt: string; firstCreatedAt: number }>();
  for (const run of runManager.getRuns(false)) {
    const key = run.sessionId || run.threadId || run.id;
    const existing = localBySession.get(key);
    if (!existing) {
      localBySession.set(key, {
        latest: run,
        firstPrompt: run.config.prompt || "",
        firstCreatedAt: run.createdAt,
      });
      continue;
    }
    if (run.createdAt < existing.firstCreatedAt && run.config.prompt.trim()) {
      existing.firstPrompt = run.config.prompt;
      existing.firstCreatedAt = run.createdAt;
    }
    if (run.updatedAt > existing.latest.updatedAt) {
      existing.latest = run;
    }
  }

  const local: SessionHistoryEntry[] = [...localBySession.entries()].map(([id, row]) => ({
    id,
    timestamp: new Date(row.latest.updatedAt || row.latest.createdAt).toISOString(),
    cwd: row.latest.config.workspace,
    source: LOCAL_SESSION_SOURCE,
    model: row.latest.config.model,
    cliVersion: undefined,
    summary: normalizeSessionTitle(row.firstPrompt || row.latest.summary || "", `Session in ${row.latest.config.workspace || "unknown cwd"}`),
  }));

  const mergedById = new Map<string, SessionHistoryEntry>();
  for (const entry of [...codex, ...local]) {
    const existing = mergedById.get(entry.id);
    if (!existing) {
      mergedById.set(entry.id, entry);
      continue;
    }

    const currentTime = Date.parse(existing.timestamp) || 0;
    const nextTime = Date.parse(entry.timestamp) || 0;
    const existingScore = existing.summary.startsWith("Session in ") ? 0 : 1;
    const nextScore = entry.summary.startsWith("Session in ") ? 0 : 1;
    const winner = nextTime > currentTime || (nextTime === currentTime && nextScore > existingScore)
      ? entry
      : existing;
    const summary = choosePreferredSessionSummary([existing, entry]);

    mergedById.set(entry.id, {
      ...winner,
      summary,
    });
  }

  const merged = [...mergedById.values()]
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  res.json(apiOk({ entries: merged }));
});

app.get("/api/sessions/:sessionId/history", (req, res) => {
  const transcript = loadCodexSessionTranscript(req.params.sessionId);
  if (!transcript) {
    res.status(404).json(apiErr("Session history not found"));
    return;
  }
  res.json(apiOk(transcript));
});

app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  sseClients.add(res);
  res.write(`event: heartbeat\ndata: ${JSON.stringify({ kind: "heartbeat", at: Date.now() })}\n\n`);

  req.on("close", () => {
    sseClients.delete(res);
  });
});

app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (isRecord(error) && error.type === "entity.too.large") {
    res.status(413).json(apiErr(`Attachment exceeds the ${Math.round(ATTACHMENT_MAX_BYTES / (1024 * 1024))} MB limit.`));
    return;
  }

  next(error);
});

function flushPersistentStateSync(): void {
  runManager.flushPersistedStateSync();
  messageStore.flushSync();
  outboxProcessor?.flushSync();
  agentScheduleManager.flushSync();
}

function stopDesktopProcesses(): void {
  if (!desktopMode) return;
  for (const run of runManager.getRuns(false)) {
    if (run.status === "running" || run.status === "queued") {
      runManager.forceStopRun(run.id, run.config.runner === "codex" ? "Luma Desktop quit before Codex finished the turn." : undefined);
    }
  }
  terminalManager.shutdown();
}

process.on("beforeExit", () => {
  flushPersistentStateSync();
});

process.on("SIGINT", () => {
  stopDesktopProcesses();
  modelCatalogService.stop();
  sessionTelegramBridge?.stop();
  flushPersistentStateSync();
  process.exit(0);
});

process.on("SIGTERM", () => {
  stopDesktopProcesses();
  modelCatalogService.stop();
  sessionTelegramBridge?.stop();
  flushPersistentStateSync();
  process.exit(0);
});

const httpServer = app.listen(API_PORT, HOST, () => {
  const address = httpServer.address();
  const listeningPort = address && typeof address === "object" ? address.port : API_PORT;
  // eslint-disable-next-line no-console
  console.log(
    `[luma-assistant/server] listening on http://${HOST}:${listeningPort} | auth=${AUTH_ENABLED ? "enabled" : "disabled"}`,
  );
  memoryRuntime.url = `http://127.0.0.1:${listeningPort}/api/mcp/memory`;
  taskRuntime.url = `http://127.0.0.1:${listeningPort}/api/mcp/tasks`;
  // Periodic scheduling pass; a no-op unless autonomous execution is enabled in the config.
  setInterval(() => { try { taskOrchestrator.tick(); } catch (error) { console.error("[orchestrator] tick failed", error); } }, 15_000).unref();
  // Daily task-system database backup (retains the 10 most recent).
  setInterval(() => { void projectStore.backup(path.join(dataDir, "backups")).catch(error => console.error("[backup] failed", error)); }, 24 * 60 * 60_000).unref();
  sessionTelegramBridge?.start();
  modelCatalogService.start();
  if (desktopMode) void refreshDesktopCursorModels();
});
remoteRelay?.attach(httpServer);

process.on("exit", () => {
  sessionTelegramBridge?.stop();
});
