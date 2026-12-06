import { Router, type Request, type Response } from "express";
import { projectApiError } from "./project-api.js";
import type { KnowledgeStore } from "./knowledge-store.js";
import type { TaskStore } from "./task-store.js";

// REST surface for Phase 10/11/12 knowledge: backlog, technical logs, decisions, deployments,
// approvals. Project-scoped. Human callers; the AI reaches the same store through the MCP.
export function createKnowledgeRouter(knowledge: KnowledgeStore, tasks: TaskStore): Router {
  const router = Router();
  const route = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    try { res.json({ ok: true, data: fn(req) }); } catch (error) { projectApiError(error, res); }
  };
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const base = "/projects/:projectId";

  router.get(`${base}/backlog`, route(req => ({ items: knowledge.listBacklog(req.params.projectId, { status: str(req.query.status), query: str(req.query.q), limit: Number(req.query.limit) || undefined }) })));
  router.post(`${base}/backlog`, route(req => ({ item: knowledge.addBacklogItem(req.params.projectId, req.body) })));
  router.patch(`${base}/backlog/:itemId`, route(req => ({ item: knowledge.updateBacklogItem(req.params.projectId, req.params.itemId, req.body) })));
  router.post(`${base}/backlog/:itemId/dismiss`, route(req => ({ item: knowledge.dismissBacklogItem(req.params.projectId, req.params.itemId) })));
  router.post(`${base}/backlog/:itemId/convert`, route(req => knowledge.convertBacklogItem(req.params.projectId, req.params.itemId,
    seed => tasks.createTask(req.params.projectId, { title: seed.title, description: seed.description, priority: seed.priority, repositoryId: seed.repositoryId }))));

  router.get(`${base}/technical-logs`, route(req => ({ logs: knowledge.searchTechnicalLogs(req.params.projectId, { query: str(req.query.q), category: str(req.query.category), taskId: str(req.query.taskId), limit: Number(req.query.limit) || undefined }) })));
  router.post(`${base}/technical-logs`, route(req => ({ log: knowledge.addTechnicalLog(req.params.projectId, req.body) })));

  router.get(`${base}/decisions`, route(req => ({ decisions: knowledge.searchDecisions(req.params.projectId, { query: str(req.query.q), status: str(req.query.status), limit: Number(req.query.limit) || undefined }) })));
  router.post(`${base}/decisions`, route(req => ({ decision: knowledge.addDecision(req.params.projectId, req.body) })));
  router.get(`${base}/decisions/:decisionId`, route(req => ({ decision: knowledge.getDecision(req.params.projectId, req.params.decisionId) })));
  router.patch(`${base}/decisions/:decisionId`, route(req => ({ decision: knowledge.updateDecision(req.params.projectId, req.params.decisionId, req.body) })));

  router.get(`${base}/deployments`, route(req => ({ deployments: knowledge.deploymentHistory(req.params.projectId, { taskId: str(req.query.taskId), environment: str(req.query.environment), limit: Number(req.query.limit) || undefined }) })));
  router.post(`${base}/deployments`, route(req => ({ deployment: knowledge.recordDeployment(req.params.projectId, req.body) })));

  router.get(`${base}/approvals`, route(req => ({ approvals: knowledge.listApprovals(req.params.projectId, { status: str(req.query.status), taskId: str(req.query.taskId), limit: Number(req.query.limit) || undefined }) })));
  router.post(`${base}/approvals`, route(req => ({ approval: knowledge.requestApproval(req.params.projectId, req.body) })));
  // A decision made through the REST API is a human action.
  router.post(`${base}/approvals/:approvalId/decide`, route(req => ({ approval: knowledge.decideApproval(req.params.projectId, req.params.approvalId, req.body, { kind: "user" }) })));
  return router;
}
