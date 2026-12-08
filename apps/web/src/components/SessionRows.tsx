import type { RunStatus } from "@luma/shared";
import { cn } from "@/lib/utils";

export function SessionRows({ sessions, selectedSessionId, onSelectSession }: {
  sessions: { id: string; title: string; status: RunStatus; running?: boolean; needsReview?: boolean; fromTask?: boolean }[];
  selectedSessionId: string | null;
  onSelectSession(id: string): void;
}): JSX.Element | null {
  if (!sessions.length) return null;
  return (
    <ul className="space-y-0.5">
      {sessions.map(({ id, title, status, running = status === "running", needsReview, fromTask }) => (
        <li key={id}>
          <button
            type="button"
            className={cn(
              "flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm focus-visible:outline focus-visible:outline-brand",
              selectedSessionId === id ? "bg-brand-soft text-brand" : "text-foreground/80 hover:bg-control-hover",
              needsReview && "font-bold",
            )}
            aria-current={selectedSessionId === id ? "true" : undefined}
            aria-description={needsReview ? "Ready to review" : running ? "Running" : undefined}
            onClick={() => onSelectSession(id)}
            title={`${title || "Session"} · ${status}${needsReview ? " · Ready to review" : ""}${fromTask ? " · Created by a task" : ""}`}
          >
            <span className="relative flex h-3 w-3 shrink-0 items-center justify-center" aria-hidden="true">
              {running ? <span className="absolute inset-0 rounded-full border border-brand/70 motion-safe:animate-spin motion-safe:border-r-transparent" /> : null}
              <span className={cn(
                "h-1.5 w-1.5 rounded-full",
                running || status === "queued" ? "bg-brand" : status === "failed" ? "bg-danger-fg" : "bg-foreground/30",
              )} />
            </span>
            <span className="min-w-0 flex-1 truncate" dir="auto">{title || "Session"}</span>
            {fromTask ? <span className="shrink-0 rounded-full border border-brand/40 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-brand" aria-label="Created by a task">Task</span> : null}
          </button>
        </li>
      ))}
    </ul>
  );
}
