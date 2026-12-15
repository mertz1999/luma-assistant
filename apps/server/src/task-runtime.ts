import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ProjectError, ProjectStore } from "./project-store.js";
import { TaskStore, type TaskActor } from "./task-store.js";
import type { KnowledgeStore } from "./knowledge-store.js";
import type { OrchestratorStore } from "./orchestrator-store.js";
import {
  taskToolSchemas, taskReadOnlyTools, knowledgeToolSchemas, knowledgeReadOnlyTools,
  type TaskToolName, type KnowledgeToolName,
} from "@luma/shared";

const ALL_SCHEMAS = { ...taskToolSchemas, ...knowledgeToolSchemas };
const READ_ONLY = new Set<string>([...taskReadOnlyTools, ...knowledgeReadOnlyTools]);
type AnyToolName = TaskToolName | KnowledgeToolName;

export type TaskGrant = {
  runId: string; sessionId: string; projectId: string;
  taskId: string | null; executionId: string | null; writable: boolean; expiresAt: number;
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// In-process MCP serving the Phase 2/3 task system to Claude, Codex and Cursor. Identity is
// derived from a per-run bearer token (never from model-supplied IDs), mirroring MemoryRuntime.
export class TaskRuntime {
  private grants = new Map<string, TaskGrant>();
  private tokens = new Map<string, string>();
  url = "";
  // Set by index.ts once the orchestrator store exists, so execution_* tools can read executions.
  executions?: OrchestratorStore;
  constructor(readonly projects: ProjectStore, readonly tasks: TaskStore, readonly knowledge: KnowledgeStore) {}

  issue(input: Omit<TaskGrant, "expiresAt" | "taskId" | "executionId"> & { taskId?: string | null; executionId?: string | null }): string {
    this.revokeRun(input.runId);
    const token = randomBytes(32).toString("hex");
    this.grants.set(digest(token), { taskId: null, executionId: null, ...input, expiresAt: Date.now() + 24 * 60 * 60_000 });
    this.tokens.set(input.runId, token);
    return token;
  }
  revokeRun(runId: string): void { for (const [key, grant] of this.grants) if (grant.runId === runId) this.grants.delete(key); this.tokens.delete(runId); }
  environment(runId: string): NodeJS.ProcessEnv {
    const token = this.tokens.get(runId);
    return token ? { LUMA_TASKS_TOKEN: token, LUMA_TASKS_URL: this.url } : {};
  }
  authenticate(token: string): TaskGrant {
    const grant = this.grants.get(digest(token));
    if (!grant || grant.expiresAt < Date.now()) throw new ProjectError("Task access has expired or is invalid.", 401);
    if (this.projects.session(grant.sessionId)?.projectId !== grant.projectId) throw new ProjectError("Session is no longer assigned to this project.", 403);
    return grant;
  }

  // The current task is fixed by the grant for autonomous executions; a session assigned to a
  // task may never act on a different one. Otherwise the model may name any task in its project.
  private resolveTaskId(grant: TaskGrant, input: Record<string, unknown>): string {
    const supplied = typeof input.taskId === "string" ? input.taskId : undefined;
    if (grant.taskId) {
      if (supplied && supplied !== grant.taskId) throw new ProjectError("This session is assigned to a specific task and cannot act on another.", 403);
      return grant.taskId;
    }
    if (supplied) return supplied;
    throw new ProjectError("No taskId was provided and this session has no assigned task.", 400);
  }

  invoke(token: string, tool: string, input: Record<string, unknown>): unknown {
    const grant = this.authenticate(token);
    if (["projectId", "sessionId", "runId", "executionId", "actor"].some(key => key in input)) throw new ProjectError("Task scope and authorship are supplied by Luma.", 403);
    if (!(tool in ALL_SCHEMAS)) throw new ProjectError("Unknown task tool.", 404);
    const name = tool as AnyToolName;
    const actor: TaskActor = { kind: "session", runId: grant.runId, sessionId: grant.sessionId };
    const { projectId } = grant;
    const rest = { ...input }; delete rest.taskId;

    // Knowledge + execution reads (available read-only).
    switch (name) {
      case "backlog_list": return { items: this.knowledge.listBacklog(projectId, input as Record<string, never>) };
      case "technical_log_search": return { logs: this.knowledge.searchTechnicalLogs(projectId, input as Record<string, never>) };
      case "decision_search": return { decisions: this.knowledge.searchDecisions(projectId, input as Record<string, never>) };
      case "deployment_history": return { deployments: this.knowledge.deploymentHistory(projectId, input as Record<string, never>) };
      case "execution_get_current": return { execution: grant.executionId && this.executions ? this.executions.getExecution(grant.executionId) : null };
      case "execution_get_history": return { executions: this.executions ? this.executions.listExecutions({ projectId, taskId: grant.taskId ?? (typeof input.taskId === "string" ? input.taskId : undefined) }) : [] };
    }

    switch (name) {
      case "project_list": return { projects: [this.projects.getProject(projectId)] };
      case "project_get": return { project: this.projects.getProject(projectId) };
      case "project_get_context": return this.projects.exportProject(projectId, "json").json;
      case "project_get_instructions": return { instructions: this.projects.getProject(projectId).instructions };
      case "project_get_architecture": return { architecture: this.projects.getProject(projectId).architecture };
      case "project_get_infrastructure": return { infrastructure: this.projects.getProject(projectId).infrastructure };
      case "task_list": return { tasks: this.tasks.listTasks(projectId, input as Record<string, never>) };
      case "task_get": return { task: this.tasks.getTask(projectId, String(input.taskId)) };
      case "task_get_current": return { task: grant.taskId ? this.tasks.getTask(projectId, grant.taskId) : null };
      case "task_get_spec": {
        const task = this.tasks.getTask(projectId, this.resolveTaskId(grant, input));
        const execution = grant.executionId && this.executions ? this.executions.getExecution(grant.executionId) : null;
        if (execution && (execution.projectId !== projectId || execution.taskId !== task.id)) throw new ProjectError("Execution is not assigned to this task.", 403);
        const snapshotId = execution?.snapshotId || task.activeSnapshotId;
        const snapshot = snapshotId ? this.tasks.getSnapshot(projectId, snapshotId) : null;
        if (snapshot && snapshot.taskId !== task.id) throw new ProjectError("Snapshot is not assigned to this task.", 403);
        const specification = grant.taskId && snapshot ? snapshot : task;
        return { taskId: task.id, title: specification.title, description: specification.description,
          spec: specification.spec, acceptanceCriteria: specification.acceptanceCriteria,
          specRevision: specification.specRevision, snapshot };
      }
      case "task_get_history": return { history: this.tasks.statusHistory(projectId, this.resolveTaskId(grant, input)) };
    }

    if (!grant.writable) throw new ProjectError("Task editing is disabled in plan/ask mode.", 403);
    switch (name) {
      case "task_create": return { task: this.tasks.createTask(projectId, input, actor) };
      case "task_update_status": return { task: this.tasks.updateStatus(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "task_update_progress": return { task: this.tasks.reportProgress(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "task_add_comment": return { comment: this.tasks.addComment(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "task_report_blocker": return { task: this.tasks.reportBlocker(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "task_request_review": return { task: this.tasks.requestReview(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "task_submit_result": return { task: this.tasks.submitResult(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "task_report_tests": return { task: this.tasks.reportTests(projectId, this.resolveTaskId(grant, input), rest, actor) };
      case "backlog_add": return { item: this.knowledge.addBacklogItem(projectId, input, actor) };
      case "backlog_update": { const { itemId, ...body } = input as { itemId: string }; return { item: this.knowledge.updateBacklogItem(projectId, itemId, body) }; }
      case "technical_log_add": return { log: this.knowledge.addTechnicalLog(projectId, { ...input, taskId: (input.taskId as string) ?? grant.taskId }, actor) };
      case "decision_add": return { decision: this.knowledge.addDecision(projectId, input, actor) };
      case "deployment_record": return { deployment: this.knowledge.recordDeployment(projectId, { ...input, taskId: (input.taskId as string) ?? grant.taskId }, actor) };
      case "request_approval": return { approval: this.knowledge.requestApproval(projectId, { ...input, taskId: grant.taskId, executionId: grant.executionId }, actor) };
    }
    throw new ProjectError("Unknown task tool.", 404);
  }

  private static descriptions: Record<AnyToolName, string> = {
    project_list: "List the Luma project this session is scoped to.",
    project_get: "Read the current project record and its knowledge fields.",
    project_get_context: "Read the full project knowledge folder (overview, instructions, architecture, infrastructure, repositories, memory).",
    project_get_instructions: "Read the current project's instructions.",
    project_get_architecture: "Read the current project's technical architecture notes.",
    project_get_infrastructure: "Read the current project's infrastructure notes.",
    task_list: "List tasks in this project. Filter by status, priority, repository or free text.",
    task_get: "Read a task in this project by id.",
    task_get_current: "Read the task this session is assigned to, or null if none.",
    task_get_spec: "Read a task's full specification and acceptance criteria (plus the frozen execution snapshot, if any).",
    task_get_history: "Read a task's immutable status/lifecycle history.",
    task_create: "Create a new task (e.g. a discovered follow-up) in this project.",
    task_update_status: "Update the task, not just chat prose. Board stages: To do=BACKLOG/READY/PAUSED; Working=QUEUED/IN_PROGRESS/TESTING/AI_REVIEW/DEPLOYING; Needs you=NEEDS_HUMAN_REVIEW/BLOCKED/FAILED/CHANGES_REQUESTED/ROLLED_BACK; Done=COMPLETED/DEPLOYED only after required verification, review and deployment. Luma validates permissions and transitions.",
    task_update_progress: "Report task progress (0-100) with a short note.",
    task_add_comment: "Add a comment or feedback note to a task.",
    task_report_blocker: "Report that a task is blocked, explaining exactly what is required to continue.",
    task_request_review: "Request human review for the task; it moves to NEEDS_HUMAN_REVIEW.",
    task_submit_result: "Submit an implementation result summary, optionally proposing a status.",
    task_report_tests: "Report test results with evidence. Never claim tests passed without evidence.",
    backlog_list: "List this project's backlog items.",
    backlog_add: "Add a discovered bug, improvement, tech-debt item or future feature to the backlog without interrupting the current task.",
    backlog_update: "Edit a backlog item (title, note, priority) using its expectedRevision.",
    technical_log_add: "Record a significant technical change (code/server/k8s/docker/db/api/network/dns/ci-cd/deps/infra/security/deployment) with previous and new state, reason, result, verification evidence and rollback instructions.",
    technical_log_search: "Search this project's technical logs.",
    decision_add: "Record an architecture decision: context, decision, reason, alternatives, consequences and related tasks.",
    decision_search: "Search this project's architecture decisions.",
    deployment_record: "Record a deployment with environment, commit, version, status, result, health checks and rollback info. Only record real deployments with evidence.",
    deployment_history: "Read this project's deployment history.",
    request_approval: "Request human review/approval (implementation, architecture, infrastructure, security, deployment or a blocked task). You cannot approve it yourself.",
    execution_get_current: "Read this run's own execution record (attempt, runner, environment, status).",
    execution_get_history: "Read the execution history for the current or a named task.",
  };

  async handle(req: Request, res: Response): Promise<void> {
    const token = req.header("authorization")?.replace(/^Bearer /, "") || "";
    let grant: TaskGrant;
    try { grant = this.authenticate(token); }
    catch (error) {
      res.status(error instanceof ProjectError ? error.status : 401).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32001, message: error instanceof Error ? error.message : "Unauthorized" } });
      return;
    }
    if (req.method !== "POST") { res.status(405).setHeader("Allow", "POST"); res.end(); return; }
    const server = new McpServer({ name: "luma-tasks", version: "0.1.0" }, { instructions: "Manage the current Luma project's tasks. Scope and authorship are supplied by Luma. Read the spec and acceptance criteria before working; report status, progress, blockers and test evidence honestly; request human review when required; never fake completion, approvals or test results." });
    const tools = (Object.keys(ALL_SCHEMAS) as AnyToolName[]).filter(name => grant.writable || READ_ONLY.has(name));
    for (const name of tools) {
      server.registerTool(name, { description: TaskRuntime.descriptions[name], inputSchema: ALL_SCHEMAS[name] }, async (args: Record<string, unknown>) => {
        try {
          const result = this.invoke(token, name, (args ?? {}) as Record<string, unknown>);
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
        } catch (error) {
          return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Task operation failed." }] };
        }
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch { if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", id: req.body?.id ?? null, error: { code: -32603, message: "Task tool transport failed." } }); }
  }
}
