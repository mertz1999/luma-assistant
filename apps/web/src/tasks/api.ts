import { request } from "@/lib/api";
import type {
  Project, Task, TaskInput, TaskStatus, TaskStatusEvent, BacklogItem, TechnicalLog,
  ArchitectureDecision, Deployment, Approval, TaskExecution, ExecutionConfig, Notification,
  SyncDevice, SyncConflict, RunnerModelCatalogs,
} from "@luma/shared";

// Typed client for the Luma task-system REST surface. Every call hits the real backend built in
// phases 1-12 (no mock data).
export const taskApi = {
  listProjects: () => request<{ projects: Project[] }>("/api/projects").then(d => d.projects),
  modelCatalogs: () => request<RunnerModelCatalogs>("/api/models"),

  listTasks: (projectId: string, params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<{ tasks: Task[] }>(`/api/projects/${projectId}/tasks${qs ? `?${qs}` : ""}`).then(d => d.tasks);
  },
  getTask: (projectId: string, taskId: string) => request<{ task: Task }>(`/api/projects/${projectId}/tasks/${taskId}`).then(d => d.task),
  createTask: (projectId: string, input: Partial<TaskInput> & { title: string }) =>
    request<{ task: Task }>(`/api/projects/${projectId}/tasks`, { method: "POST", body: JSON.stringify(input) }).then(d => d.task),
  updateTask: (projectId: string, taskId: string, body: Record<string, unknown>) =>
    request<{ task: Task }>(`/api/projects/${projectId}/tasks/${taskId}`, { method: "PATCH", body: JSON.stringify(body) }).then(d => d.task),
  updateTaskStatus: (projectId: string, taskId: string, status: TaskStatus, note = "") =>
    request<{ task: Task }>(`/api/projects/${projectId}/tasks/${taskId}/status`, { method: "POST", body: JSON.stringify({ status, note }) }).then(d => d.task),
  reviewDecision: (projectId: string, taskId: string, decision: string, note = "") =>
    request(`/api/projects/${projectId}/tasks/${taskId}/review-decision`, { method: "POST", body: JSON.stringify({ decision, note }) }),
  taskHistory: (projectId: string, taskId: string) => request<{ history: TaskStatusEvent[] }>(`/api/projects/${projectId}/tasks/${taskId}/history`).then(d => d.history),
  runTaskNow: (projectId: string, taskId: string) => request<{ execution: TaskExecution }>(`/api/projects/${projectId}/tasks/${taskId}/run-now`, { method: "POST", body: "{}" }).then(d => d.execution),
  archiveTask: (projectId: string, taskId: string, expectedRevision: number) =>
    request(`/api/projects/${projectId}/tasks/${taskId}/archive`, { method: "POST", body: JSON.stringify({ expectedRevision }) }),

  listBacklog: (projectId: string) => request<{ items: BacklogItem[] }>(`/api/projects/${projectId}/backlog`).then(d => d.items),
  addBacklog: (projectId: string, body: { title: string; note?: string; priority?: string }) =>
    request<{ item: BacklogItem }>(`/api/projects/${projectId}/backlog`, { method: "POST", body: JSON.stringify(body) }).then(d => d.item),
  convertBacklog: (projectId: string, itemId: string) => request(`/api/projects/${projectId}/backlog/${itemId}/convert`, { method: "POST", body: "{}" }),

  listTechLogs: (projectId: string, q = "") => request<{ logs: TechnicalLog[] }>(`/api/projects/${projectId}/technical-logs${q ? `?q=${encodeURIComponent(q)}` : ""}`).then(d => d.logs),
  listDecisions: (projectId: string) => request<{ decisions: ArchitectureDecision[] }>(`/api/projects/${projectId}/decisions`).then(d => d.decisions),
  listDeployments: (projectId: string) => request<{ deployments: Deployment[] }>(`/api/projects/${projectId}/deployments`).then(d => d.deployments),
  listApprovals: (projectId: string, status = "open") => request<{ approvals: Approval[] }>(`/api/projects/${projectId}/approvals?status=${status}`).then(d => d.approvals),
  decideApproval: (projectId: string, approvalId: string, decision: string, note = "") =>
    request(`/api/projects/${projectId}/approvals/${approvalId}/decide`, { method: "POST", body: JSON.stringify({ decision, note }) }),

  orchestratorConfig: () => request<{ config: ExecutionConfig; active: TaskExecution[] }>("/api/orchestrator/config"),
  setOrchestratorConfig: (config: Partial<ExecutionConfig>) => request<{ config: ExecutionConfig }>("/api/orchestrator/config", { method: "PUT", body: JSON.stringify(config) }).then(d => d.config),
  orchestratorAction: (action: string) => request<{ config: ExecutionConfig }>(`/api/orchestrator/${action}`, { method: "POST", body: "{}" }).then(d => d.config),
  listExecutions: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<{ executions: TaskExecution[] }>(`/api/orchestrator/executions${qs ? `?${qs}` : ""}`).then(d => d.executions);
  },

  notifications: (projectId?: string) => request<{ notifications: Notification[]; unread: number }>(`/api/notifications${projectId ? `?projectId=${projectId}` : ""}`),
  markNotificationRead: (id: string) => request(`/api/notifications/${id}/read`, { method: "POST", body: "{}" }),
  markAllNotificationsRead: () => request("/api/notifications/read-all", { method: "POST", body: "{}" }),

  syncStatus: () => request<{ deviceId: string; latestSeq: number; devices: SyncDevice[]; openConflicts: number }>("/api/sync/status"),
  syncConflicts: () => request<{ conflicts: SyncConflict[] }>("/api/sync/conflicts").then(d => d.conflicts),
  resolveSyncConflict: (id: string, choice: "local" | "remote") => request(`/api/sync/conflicts/${id}/resolve`, { method: "POST", body: JSON.stringify({ choice }) }),
};
