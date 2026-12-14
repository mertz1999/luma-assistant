import { createAuthenticatedEventSource } from "@/lib/api";
import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { TaskStatus } from "@luma/shared";

// Live updates: the server already broadcasts task/knowledge/notification/sync events over the
// shared SSE stream. We refetch task-system queries when any of them arrive.
const TASK_EVENTS = new Set(["task.updated", "knowledge.updated", "notification.created", "sync.updated", "project.updated", "repository.updated", "run.completed", "run.failed", "run.started"]);
export function useTaskSystemLiveUpdates(): void {
  const client = useQueryClient();
  useEffect(() => {
    const source = createAuthenticatedEventSource();
    const refresh = () => client.invalidateQueries({ queryKey: ["tasks"] });
    for (const kind of TASK_EVENTS) source.addEventListener(kind, refresh);
    return () => source.close();
  }, [client]);
}

const STATUS_TONE: Partial<Record<TaskStatus, string>> = {
  BACKLOG: "text-foreground/60", READY: "text-foreground/70", QUEUED: "text-brand", IN_PROGRESS: "text-brand",
  TESTING: "text-accent", AI_REVIEW: "text-accent", NEEDS_HUMAN_REVIEW: "text-accent",
  CHANGES_REQUESTED: "text-accent", BLOCKED: "text-danger-fg", COMPLETED: "text-emerald-600",
  DEPLOYING: "text-brand", DEPLOYED: "text-emerald-600", FAILED: "text-danger-fg",
  PAUSED: "text-foreground/60", CANCELLED: "text-foreground/60", ROLLED_BACK: "text-danger-fg",
};
export function StatusBadge({ status, label }: { status: TaskStatus; label?: string }): JSX.Element {
  return <Badge className={cn("border-current/30", STATUS_TONE[status] ?? "text-foreground/70", label && "font-sans text-xs normal-case tracking-normal")}>{label || status.replace(/_/g, " ")}</Badge>;
}

const PRIORITY_TONE: Record<string, string> = {
  P0: "text-danger-fg border-danger-fg/40", P1: "text-accent border-accent/40", P2: "text-foreground/70",
  P3: "text-foreground/60", P4: "text-foreground/60",
};
export function PriorityBadge({ priority }: { priority: string }): JSX.Element {
  return <Badge className={cn(PRIORITY_TONE[priority] ?? "")}>{priority}</Badge>;
}

export function relativeTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const mins = Math.round(diff / 60000);
  if (Math.abs(mins) < 1) return "just now";
  if (Math.abs(mins) < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (Math.abs(hours) < 24) return `${hours}h ago`;
  return new Date(ms).toLocaleDateString();
}

export const TASK_STATUSES: TaskStatus[] = [
  "BACKLOG", "READY", "QUEUED", "IN_PROGRESS", "TESTING", "AI_REVIEW", "NEEDS_HUMAN_REVIEW",
  "CHANGES_REQUESTED", "BLOCKED", "COMPLETED", "DEPLOYING", "DEPLOYED", "FAILED", "PAUSED", "CANCELLED", "ROLLED_BACK",
];
export const KANBAN_COLUMNS: TaskStatus[] = TASK_STATUSES;
export const PRIORITIES = ["P0", "P1", "P2", "P3", "P4"] as const;

export function Empty({ children }: { children: React.ReactNode }): JSX.Element {
  return <div className="rounded-lg border border-dashed border-card-border p-6 text-center text-sm text-foreground/60">{children}</div>;
}

export function SectionTitle({ title, actions }: { title: string; actions?: React.ReactNode }): JSX.Element {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-base font-semibold text-foreground">{title}</h1>
      {actions}
    </div>
  );
}
