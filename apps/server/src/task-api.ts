import { Router, type Request, type Response } from "express";
import { projectApiError } from "./project-api.js";
import type { TaskStore } from "./task-store.js";
import type { TaskListFilter, TaskStatus, TaskPriority } from "@luma/shared";

function listFilter(req: Request): TaskListFilter {
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return {
    status: str(req.query.status) as TaskStatus | undefined,
    priority: str(req.query.priority) as TaskPriority | undefined,
    repositoryId: str(req.query.repositoryId),
    assignedRunner: str(req.query.assignedRunner),
    query: str(req.query.q),
    includeArchived: req.query.includeArchived === "1",
    includeCancelled: req.query.includeCancelled === "1",
    limit: Number(req.query.limit) || undefined,
    offset: Number(req.query.offset) || undefined,
  };
}

// REST surface for Phase 2 task management. All routes are project-scoped. AI-driven lifecycle
// transitions arrive through the luma-tasks MCP (Phases 3 & 6), not these editor routes.
export function createTaskRouter(store: TaskStore): Router {
  const router = Router();
  const route = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    try { res.json({ ok: true, data: fn(req) }); } catch (error) { projectApiError(error, res); }
  };
  const base = "/projects/:projectId/tasks";
  router.get(base, route(req => ({ tasks: store.listTasks(req.params.projectId, listFilter(req)) })));
  router.post(base, route(req => ({ task: store.createTask(req.params.projectId, req.body) })));
  router.get(`${base}/:taskId`, route(req => ({ task: store.getTask(req.params.projectId, req.params.taskId) })));
  router.patch(`${base}/:taskId`, route(req => ({ task: store.updateTask(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/reorder`, route(req => ({ task: store.reorderTask(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/duplicate`, route(req => ({ task: store.duplicateTask(req.params.projectId, req.params.taskId) })));
  router.post(`${base}/:taskId/archive`, route(req => ({ task: store.archiveTask(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/unarchive`, route(req => ({ task: store.unarchiveTask(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/cancel`, route(req => ({ task: store.cancelTask(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/status`, route(req => ({ task: store.updateStatus(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/progress`, route(req => ({ task: store.reportProgress(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/blocker`, route(req => ({ task: store.reportBlocker(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/request-review`, route(req => ({ task: store.requestReview(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/review-decision`, route(req => ({ task: store.recordReviewDecision(req.params.projectId, req.params.taskId, req.body, { kind: "user" }) })));
  router.post(`${base}/:taskId/result`, route(req => ({ task: store.submitResult(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/tests`, route(req => ({ task: store.reportTests(req.params.projectId, req.params.taskId, req.body) })));
  router.post(`${base}/:taskId/deployment-status`, route(req => ({ task: store.setDeploymentStatus(req.params.projectId, req.params.taskId, req.body) })));
  router.get(`${base}/:taskId/history`, route(req => ({ history: store.statusHistory(req.params.projectId, req.params.taskId) })));
  router.get(`${base}/:taskId/spec-history`, route(req => ({ revisions: store.specHistory(req.params.projectId, req.params.taskId) })));
  router.get(`${base}/:taskId/comments`, route(req => ({ comments: store.listComments(req.params.projectId, req.params.taskId) })));
  router.post(`${base}/:taskId/comments`, route(req => ({ comment: store.addComment(req.params.projectId, req.params.taskId, req.body) })));
  return router;
}
