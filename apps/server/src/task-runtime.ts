import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ProjectError, ProjectStore } from "./project-store.js";
import { TaskStore, type TaskActor } from "./task-store.js";
import { taskToolSchemas, taskReadOnlyTools, type TaskToolName } from "@luma/shared";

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
  constructor(readonly projects: ProjectStore, readonly tasks: TaskStore) {}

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
    if (!(tool in taskToolSchemas)) throw new ProjectError("Unknown task tool.", 404);
    const name = tool as TaskToolName;
    const actor: TaskActor = { kind: "session", runId: grant.runId, sessionId: grant.sessionId };
    const { projectId } = grant;
    const rest = { ...input }; delete rest.taskId;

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
      case "task_get_spec": { const task = this.tasks.getTask(projectId, this.resolveTaskId(grant, input)); return { taskId: task.id, title: task.title, description: task.description, spec: task.spec, acceptanceCriteria: task.acceptanceCriteria, specRevision: task.specRevision, snapshot: task.activeSnapshotId ? this.tasks.getSnapshot(projectId, task.activeSnapshotId) : null }; }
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
    }
    throw new ProjectError("Unknown task tool.", 404);
  }

  private static descriptions: Record<TaskToolName, string> = {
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
    task_update_status: "Report a task status transition. Luma validates the transition and your permissions.",
    task_update_progress: "Report task progress (0-100) with a short note.",
    task_add_comment: "Add a comment or feedback note to a task.",
    task_report_blocker: "Report that a task is blocked, explaining exactly what is required to continue.",
    task_request_review: "Request human review for the task; it moves to NEEDS_HUMAN_REVIEW.",
    task_submit_result: "Submit an implementation result summary, optionally proposing a status.",
    task_report_tests: "Report test results with evidence. Never claim tests passed without evidence.",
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
    const tools = (Object.keys(taskToolSchemas) as TaskToolName[]).filter(name => grant.writable || taskReadOnlyTools.includes(name));
    for (const name of tools) {
      server.registerTool(name, { description: TaskRuntime.descriptions[name], inputSchema: taskToolSchemas[name] }, async (args: Record<string, unknown>) => {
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
