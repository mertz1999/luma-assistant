import { loadStoredAuthSession } from "@/App";
import { setApiAuthToken } from "@/lib/api";
import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { ExecutionConfig, Project } from "@luma/shared";
import { TASK_STAGES, getTaskStage } from "@luma/shared";
import { useUiStore } from "@/store/useUiStore";
import { taskApi } from "./api";
import { TasksView } from "./TasksView";
import { StatusBadge, PriorityBadge, relativeTime, Empty, SectionTitle, useTaskSystemLiveUpdates } from "./shared";

const SECTIONS = ["Dashboard", "Tasks", "Backlog", "Scheduler", "Active Workers", "Review Center", "Technical Logs", "Deployments", "Sync"] as const;
type Section = (typeof SECTIONS)[number];

export function TaskSystemApp(): JSX.Element {
  // Direct board links/reloads must restore the same cloud login as the main app.
  useState(() => {
    const session = loadStoredAuthSession();
    if (session) setApiAuthToken(session.token);
    return null;
  });
  useEffect(() => {
    const signIn = () => { window.location.hash = "#/"; };
    window.addEventListener("luma:unauthorized", signIn);
    return () => window.removeEventListener("luma:unauthorized", signIn);
  }, []);
  useTaskSystemLiveUpdates();
  const theme = useUiStore(state => state.theme);
  const toggleTheme = useUiStore(state => state.toggleTheme);
  // The Task System renders outside the main App shell, so apply the stored theme here too —
  // otherwise opening #/tasks directly would not get the dark palette or the `dark` class.
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.classList.toggle("dark", theme === "dark");
  }, [theme]);
  const [section, setSection] = useState<Section>("Tasks");
  const projects = useQuery({ queryKey: ["tasks", "projects"], queryFn: taskApi.listProjects });
  const [projectId, setProjectId] = useState<string>("");
  const notifications = useQuery({ queryKey: ["tasks", "notifications"], queryFn: () => taskApi.notifications(), refetchInterval: 30000 });

  const active = projectId;

  return (
    <div className="flex h-screen flex-col bg-background text-foreground sm:flex-row">
      <aside className="flex w-full shrink-0 flex-col border-b border-card-border p-3 sm:w-44 sm:border-b-0 sm:border-r">
        <a href="#/" className="mb-3 text-xs text-foreground/70 hover:text-foreground">← Back to Luma</a>
        <div className="mb-2 hidden text-sm font-semibold sm:block">Task System</div>
        <nav aria-label="Task navigation" className="flex flex-wrap gap-1 sm:block sm:space-y-1">
          {(["Tasks", "Review Center"] as const).map(s => (
            <button key={s} aria-current={section === s ? "page" : undefined} onClick={() => setSection(s)} className={cn("rounded-md px-2.5 py-2 text-left text-sm sm:w-full", section === s ? "bg-control-hover font-medium text-foreground" : "text-foreground/70 hover:text-foreground")}>
              {s}
              {s === "Review Center" && notifications.data?.unread ? <span className="ml-1 rounded-full bg-accent px-1.5 text-[10px] text-white">{notifications.data.unread}</span> : null}
            </button>
          ))}
          <details open={section !== "Tasks" && section !== "Review Center" || undefined} className="text-sm"><summary className="cursor-pointer rounded-md px-2.5 py-2 text-foreground/70 focus-visible:outline focus-visible:outline-brand">Advanced</summary><div className="mt-1 space-y-1">{SECTIONS.filter(s => s !== "Tasks" && s !== "Review Center").map(s => <button key={s} aria-current={section === s ? "page" : undefined} onClick={() => setSection(s)} className={cn("block w-full rounded-md px-2.5 py-2 text-left text-sm", section === s ? "bg-control-hover font-medium" : "text-foreground/70 hover:text-foreground")}>{s}</button>)}</div></details>
        </nav>
      </aside>

      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto p-3 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <select aria-label="Project filter" value={active} onChange={e => setProjectId(e.target.value)} className="h-8 rounded-md border border-card-border bg-control px-2 text-sm">
            <option value="">ALL — All projects</option>
            {(projects.data ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <NotificationBell />
          <button type="button" onClick={toggleTheme} title="Toggle light/dark" className="rounded-md border border-card-border px-2.5 py-1.5 text-sm text-foreground/70 hover:text-foreground">
            {theme === "dark" ? "☾ Dark" : "☀ Light"}
          </button>
        </div>
        {section === "Dashboard" ? <Dashboard projectId={active} />
          : section === "Tasks" ? <TasksView key={active || "all"} projectId={active} projects={projects.data ?? []} />
          : section === "Backlog" ? <Backlog key={active || "all"} projectId={active} projects={projects.data ?? []} />
          : section === "Scheduler" ? <Scheduler />
          : section === "Active Workers" ? <Workers />
          : section === "Review Center" ? <ReviewCenter projectId={active} />
          : section === "Technical Logs" ? <TechnicalLogs projectId={active} />
          : section === "Deployments" ? <Deployments projectId={active} />
          : <Sync />}
      </main>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number | string; tone?: string }): JSX.Element {
  return (
    <Card><CardContent className="py-3">
      <div className={cn("text-2xl font-semibold", tone)}>{value}</div>
      <div className="text-xs text-foreground/60">{label}</div>
    </CardContent></Card>
  );
}

function Dashboard({ projectId }: { projectId: string }): JSX.Element {
  const tasks = useQuery({ queryKey: ["tasks", "list", projectId, { includeArchived: "1" }], queryFn: () => taskApi.listTasks(projectId, { includeArchived: "1" }) });
  const orch = useQuery({ queryKey: ["tasks", "orch"], queryFn: taskApi.orchestratorConfig });
  const sync = useQuery({ queryKey: ["tasks", "sync"], queryFn: taskApi.syncStatus });
  const list = tasks.data ?? [];
  const activeIds = new Set(orch.data?.active.map(execution => execution.taskId));
  return (
    <div>
      <SectionTitle title="Dashboard" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {TASK_STAGES.map(stage => <Stat key={stage.id} label={stage.label} value={list.filter(task => getTaskStage(task, activeIds.has(task.id)) === stage.id).length} />)}
      </div>
      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
        <Card><CardHeader><CardTitle>Autonomous execution</CardTitle></CardHeader><CardContent className="text-sm">
          <div className="flex items-center justify-between"><span>Status</span><StatusChip on={!!orch.data?.config.enabled && !orch.data?.config.paused && !orch.data?.config.emergencyStopped} /></div>
          <div className="mt-1 flex items-center justify-between text-foreground/60"><span>Concurrency</span><span>{orch.data?.config.maxConcurrentTasks} total · {orch.data?.config.maxConcurrentPerProject}/project</span></div>
        </CardContent></Card>
        <Card><CardHeader><CardTitle>Synchronization</CardTitle></CardHeader><CardContent className="text-sm">
          <div className="flex items-center justify-between"><span>Device</span><span className="text-foreground/60">{sync.data?.deviceId}</span></div>
          <div className="mt-1 flex items-center justify-between text-foreground/60"><span>Open conflicts</span><span className={sync.data?.openConflicts ? "text-danger-fg" : ""}>{sync.data?.openConflicts ?? 0}</span></div>
        </CardContent></Card>
      </div>
    </div>
  );
}

function StatusChip({ on }: { on: boolean }): JSX.Element {
  return <span className={cn("rounded-full px-2 py-0.5 text-xs", on ? "bg-emerald-500/15 text-emerald-600" : "bg-control text-foreground/60")}>{on ? "Running" : "Idle"}</span>;
}

function Backlog({ projectId, projects }: { projectId: string; projects: Project[] }): JSX.Element {
  const client = useQueryClient();
  const items = useQuery({ queryKey: ["tasks", "backlog", projectId], queryFn: () => taskApi.listBacklog(projectId) });
  const [title, setTitle] = useState("");
  const invalidate = () => client.invalidateQueries({ queryKey: ["tasks"] });
  const [targetProject, setTargetProject] = useState(projectId);
  const add = useMutation({ mutationFn: () => taskApi.addBacklog(targetProject, { title }), onSuccess: () => { setTitle(""); invalidate(); } });
  const convert = useMutation({ mutationFn: (item: { id: string; projectId: string }) => taskApi.convertBacklog(item.projectId, item.id), onSuccess: invalidate });
  return (
    <div>
      <SectionTitle title="Backlog" />
      <div className="mb-3 flex gap-2">
        {!projectId ? <select aria-label="Backlog project" value={targetProject} onChange={e => setTargetProject(e.target.value)} className="h-8 rounded-md border border-card-border bg-control px-2 text-sm"><option value="">Choose project…</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select> : null}
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Quick idea / bug / improvement…" className="h-8 flex-1 rounded-md border border-card-border bg-control px-2 text-sm" />
        <Button size="sm" disabled={!targetProject || !title.trim() || add.isPending} onClick={() => add.mutate()}>Add</Button>
      </div>
      {!items.data?.length ? <Empty>Backlog is empty.</Empty> : (
        <div className="space-y-2">
          {items.data.map(i => (
            <Card key={i.id}><CardContent className="flex items-center justify-between py-2.5">
              <div><div className="text-sm font-medium">{i.title}</div>{i.note && <div className="text-xs text-foreground/60">{i.note}</div>}</div>
              <div className="flex items-center gap-2"><PriorityBadge priority={i.priority} />
                {i.status === "open" ? <Button size="sm" variant="ghost" disabled={convert.isPending} onClick={() => convert.mutate(i)}>Convert to task</Button>
                  : <span className="text-xs text-foreground/60">{i.status}</span>}</div>
            </CardContent></Card>
          ))}
        </div>
      )}
    </div>
  );
}

function Scheduler(): JSX.Element {
  const client = useQueryClient();
  const q = useQuery({ queryKey: ["tasks", "orch"], queryFn: taskApi.orchestratorConfig });
  const [draft, setDraft] = useState<Partial<ExecutionConfig> | null>(null);
  const cfg = { ...(q.data?.config as ExecutionConfig), ...draft } as ExecutionConfig;
  const invalidate = () => client.invalidateQueries({ queryKey: ["tasks", "orch"] });
  const save = useMutation({ mutationFn: () => taskApi.setOrchestratorConfig(draft ?? {}), onSuccess: () => { setDraft(null); invalidate(); } });
  const action = useMutation({ mutationFn: (a: string) => taskApi.orchestratorAction(a), onSuccess: invalidate });
  if (!q.data) return <Empty>Loading…</Empty>;
  const set = (patch: Partial<ExecutionConfig>) => setDraft({ ...draft, ...patch });
  const num = (label: string, value: number, patch: (n: number) => Partial<ExecutionConfig>) => (
    <label className="flex items-center justify-between gap-2 text-sm"><span className="text-foreground/60">{label}</span>
      <input type="number" value={value} onChange={e => set(patch(Number(e.target.value)))} className="h-8 w-20 rounded-md border border-card-border bg-control px-2 text-right text-sm" /></label>
  );
  return (
    <div>
      <SectionTitle title="Scheduler" actions={
        <div className="flex items-center gap-3">
          <span className={cn("flex items-center gap-1.5 text-xs", cfg.enabled ? "text-emerald-600" : "text-foreground/60")}>
            <span className={cn("h-2 w-2 rounded-full", cfg.enabled ? "bg-emerald-500" : "bg-foreground/30")} />
            {cfg.enabled ? "Running" : "Stopped"}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={cfg.enabled}
            disabled={action.isPending}
            onClick={() => action.mutate(cfg.enabled ? "disable" : "enable")}
            title={cfg.enabled ? "Stop autonomous execution" : "Start autonomous execution"}
            className={cn("relative inline-flex h-6 w-11 items-center rounded-full transition disabled:opacity-50", cfg.enabled ? "bg-emerald-500" : "bg-control-hover")}
          >
            <span className={cn("inline-block h-5 w-5 transform rounded-full bg-white shadow transition", cfg.enabled ? "translate-x-5" : "translate-x-0.5")} />
          </button>
        </div>
      } />
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Card><CardHeader><CardTitle>Concurrency & workers</CardTitle></CardHeader><CardContent className="space-y-2">
          {num("Max concurrent tasks", cfg.maxConcurrentTasks, n => ({ maxConcurrentTasks: n }))}
          {num("Max per project", cfg.maxConcurrentPerProject, n => ({ maxConcurrentPerProject: n }))}
          {num("Claude workers", cfg.workers.claude, n => ({ workers: { ...cfg.workers, claude: n } }))}
          {num("Codex workers", cfg.workers.codex, n => ({ workers: { ...cfg.workers, codex: n } }))}
          {num("Cursor workers", cfg.workers.cursor, n => ({ workers: { ...cfg.workers, cursor: n } }))}
          {num("Reserved manual slots", cfg.reservedManualSlots, n => ({ reservedManualSlots: n }))}
          {num("Retry max attempts", cfg.retry.maxAttempts, n => ({ retry: { maxAttempts: n } }))}
        </CardContent></Card>
        <Card><CardHeader><CardTitle>Working hours</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
          <label className="flex items-center justify-between"><span className="text-foreground/60">Restrict to a window</span>
            <input type="checkbox" checked={cfg.schedule.enabled} onChange={e => set({ schedule: { ...cfg.schedule, enabled: e.target.checked } })} /></label>
          <label className="flex items-center justify-between gap-2"><span className="text-foreground/60">Start</span>
            <input value={cfg.schedule.start} onChange={e => set({ schedule: { ...cfg.schedule, start: e.target.value } })} className="h-8 w-20 rounded-md border border-card-border bg-control px-2 text-sm" /></label>
          <label className="flex items-center justify-between gap-2"><span className="text-foreground/60">End</span>
            <input value={cfg.schedule.end} onChange={e => set({ schedule: { ...cfg.schedule, end: e.target.value } })} className="h-8 w-20 rounded-md border border-card-border bg-control px-2 text-sm" /></label>
          <label className="flex items-center justify-between gap-2"><span className="text-foreground/60">Timezone</span>
            <input value={cfg.schedule.timezone} onChange={e => set({ schedule: { ...cfg.schedule, timezone: e.target.value } })} className="h-8 w-40 rounded-md border border-card-border bg-control px-2 text-sm" /></label>
        </CardContent></Card>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" disabled={!draft || save.isPending} onClick={() => save.mutate()}>Save settings</Button>
        {draft && <span className="text-xs text-foreground/60">Unsaved changes</span>}
      </div>
    </div>
  );
}

function Workers(): JSX.Element {
  const execs = useQuery({ queryKey: ["tasks", "executions"], queryFn: () => taskApi.listExecutions({ limit: "50" }), refetchInterval: 10000 });
  const running = (execs.data ?? []).filter(e => e.status === "running");
  const history = (execs.data ?? []).filter(e => e.status !== "running");
  return (
    <div>
      <SectionTitle title="Active Workers" />
      {!running.length ? <Empty>No workers are running.</Empty> : (
        <div className="space-y-2">{running.map(e => (
          <Card key={e.id}><CardContent className="flex items-center justify-between py-2.5 text-sm">
            <div><span className="font-medium">{e.runner}</span> · {e.model || "default"} · {e.environment}<div className="text-xs text-foreground/60">attempt {e.attempt} · branch {e.branch ?? "—"} · started {relativeTime(e.startedAt)}</div></div>
            <StatusBadge status={"IN_PROGRESS"} />
          </CardContent></Card>
        ))}</div>
      )}
      <h2 className="mb-2 mt-4 text-sm font-semibold">Recent executions</h2>
      {!history.length ? <Empty>No past executions.</Empty> : (
        <Card><table className="w-full text-sm"><tbody>
          {history.map(e => (
            <tr key={e.id} className="border-b border-card-border/50"><td className="px-3 py-2">{e.runner}</td><td className="px-3 py-2 text-foreground/60">attempt {e.attempt}</td>
              <td className="px-3 py-2">{e.status}</td><td className="px-3 py-2 text-xs text-foreground/60">{relativeTime(e.finishedAt ?? e.createdAt)}</td></tr>
          ))}
        </tbody></table></Card>
      )}
    </div>
  );
}

function ReviewCenter({ projectId }: { projectId: string }): JSX.Element {
  const client = useQueryClient();
  const approvals = useQuery({ queryKey: ["tasks", "approvals", projectId], queryFn: () => taskApi.listApprovals(projectId, "requested") });
  const decide = useMutation({ mutationFn: ({ id, projectId: owner, decision }: { id: string; projectId: string; decision: string }) => taskApi.decideApproval(owner, id, decision), onSuccess: () => client.invalidateQueries({ queryKey: ["tasks"] }) });
  return (
    <div>
      <SectionTitle title="Review Center" />
      {!approvals.data?.length ? <Empty>No pending reviews.</Empty> : (
        <div className="space-y-2">{approvals.data.map(a => (
          <Card key={a.id}><CardContent className="py-3">
            <div className="mb-1 flex items-center gap-2"><span className="text-sm font-medium capitalize">{a.kind.replace(/_/g, " ")}</span>{a.requestedByKind === "session" && <span className="text-xs text-foreground/60">requested by AI</span>}</div>
            <div className="mb-2 text-sm">{a.summary}</div>
            {a.proposedAction && <div className="mb-2 rounded-md bg-control/50 p-2 text-xs">Proposed: {a.proposedAction}</div>}
            <div className="flex gap-2">
              <Button size="sm" onClick={() => decide.mutate({ id: a.id, projectId: a.projectId, decision: "approved" })}>Approve</Button>
              <Button size="sm" variant="ghost" onClick={() => decide.mutate({ id: a.id, projectId: a.projectId, decision: "changes_requested" })}>Request changes</Button>
              <Button size="sm" variant="danger" onClick={() => decide.mutate({ id: a.id, projectId: a.projectId, decision: "rejected" })}>Reject</Button>
            </div>
          </CardContent></Card>
        ))}</div>
      )}
    </div>
  );
}

function TechnicalLogs({ projectId }: { projectId: string }): JSX.Element {
  const [q, setQ] = useState("");
  const logs = useQuery({ queryKey: ["tasks", "logs", projectId, q], queryFn: () => taskApi.listTechLogs(projectId, q) });
  return (
    <div>
      <SectionTitle title="Technical Logs" actions={<input value={q} onChange={e => setQ(e.target.value)} placeholder="Search…" className="h-8 w-56 rounded-md border border-card-border bg-control px-2 text-sm" />} />
      {!logs.data?.length ? <Empty>No technical logs recorded.</Empty> : (
        <div className="space-y-2">{logs.data.map(l => (
          <Card key={l.id}><CardContent className="py-2.5 text-sm">
            <div className="flex items-center gap-2"><PriorityBadge priority={l.category.toUpperCase().slice(0, 4)} /><span className="font-medium">{l.resource}</span><span className="text-xs text-foreground/60">{l.authorKind === "session" ? "AI" : "human"} · {relativeTime(l.createdAt)}</span></div>
            <div className="mt-1 text-xs text-foreground/60">{l.reason}</div>
            {l.newState && <div className="mt-1 text-xs">→ {l.newState}</div>}
            {l.verification && <div className="mt-1 text-xs text-emerald-600">✓ {l.verification}</div>}
          </CardContent></Card>
        ))}</div>
      )}
    </div>
  );
}

function Deployments({ projectId }: { projectId: string }): JSX.Element {
  const deployments = useQuery({ queryKey: ["tasks", "deployments", projectId], queryFn: () => taskApi.listDeployments(projectId) });
  return (
    <div>
      <SectionTitle title="Deployments" />
      {!deployments.data?.length ? <Empty>No deployments recorded.</Empty> : (
        <Card><table className="w-full text-sm"><thead className="border-b border-card-border text-left text-xs text-foreground/60"><tr><th className="px-3 py-2">Environment</th><th className="px-3 py-2">Version</th><th className="px-3 py-2">Commit</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">When</th></tr></thead>
          <tbody>{deployments.data.map(d => (
            <tr key={d.id} className="border-b border-card-border/50"><td className="px-3 py-2 font-medium">{d.environment}</td><td className="px-3 py-2">{d.version || "—"}</td><td className="px-3 py-2 font-mono text-xs">{d.commitHash.slice(0, 10) || "—"}</td>
              <td className={cn("px-3 py-2", d.status === "failed" ? "text-danger-fg" : d.status === "succeeded" ? "text-emerald-600" : "")}>{d.status}</td><td className="px-3 py-2 text-xs text-foreground/60">{relativeTime(d.createdAt)}</td></tr>
          ))}</tbody></table></Card>
      )}
    </div>
  );
}

function Sync(): JSX.Element {
  const client = useQueryClient();
  const status = useQuery({ queryKey: ["tasks", "sync"], queryFn: taskApi.syncStatus });
  const conflicts = useQuery({ queryKey: ["tasks", "sync-conflicts"], queryFn: taskApi.syncConflicts });
  const resolve = useMutation({ mutationFn: ({ id, choice }: { id: string; choice: "local" | "remote" }) => taskApi.resolveSyncConflict(id, choice), onSuccess: () => client.invalidateQueries({ queryKey: ["tasks", "sync"] }) });
  return (
    <div>
      <SectionTitle title="Synchronization" />
      <Card className="mb-3"><CardContent className="py-3 text-sm">
        <div className="flex items-center justify-between"><span>This device</span><span className="text-foreground/60">{status.data?.deviceId} · seq {status.data?.latestSeq}</span></div>
        <div className="mt-2 text-xs text-foreground/60">Known devices: {(status.data?.devices ?? []).map(d => `${d.name} (${d.kind})`).join(", ") || "—"}</div>
      </CardContent></Card>
      <h2 className="mb-2 text-sm font-semibold">Conflicts</h2>
      {!conflicts.data?.length ? <Empty>No conflicts. Everything is in sync.</Empty> : (
        <div className="space-y-2">{conflicts.data.map(c => (
          <Card key={c.id}><CardContent className="py-3 text-sm">
            <div className="mb-1 font-medium">{c.entityType} · {c.entityId.slice(0, 8)}</div>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-md bg-control/50 p-2"><div className="mb-1 text-foreground/60">Local (rev {c.localRevision})</div><pre className="whitespace-pre-wrap">{(c.localPayload ?? "deleted").slice(0, 300)}</pre></div>
              <div className="rounded-md bg-control/50 p-2"><div className="mb-1 text-foreground/60">Remote (rev {c.remoteRevision})</div><pre className="whitespace-pre-wrap">{(c.remotePayload ?? "deleted").slice(0, 300)}</pre></div>
            </div>
            <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => resolve.mutate({ id: c.id, choice: "local" })}>Keep local</Button><Button size="sm" variant="ghost" onClick={() => resolve.mutate({ id: c.id, choice: "remote" })}>Take remote</Button></div>
          </CardContent></Card>
        ))}</div>
      )}
    </div>
  );
}

function NotificationBell(): JSX.Element {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const notifications = useQuery({ queryKey: ["tasks", "notifications"], queryFn: () => taskApi.notifications(), refetchInterval: 30000 });
  const readAll = useMutation({ mutationFn: taskApi.markAllNotificationsRead, onSuccess: () => client.invalidateQueries({ queryKey: ["tasks", "notifications"] }) });
  return (
    <div className="relative ml-auto">
      <button onClick={() => setOpen(o => !o)} className="relative rounded-md border border-card-border px-2.5 py-1.5 text-sm">
        Notifications{notifications.data?.unread ? <span className="ml-1 rounded-full bg-accent px-1.5 text-[10px] text-white">{notifications.data.unread}</span> : null}
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-80 rounded-lg border border-card-border bg-card p-2 shadow-soft">
          <div className="mb-1 flex items-center justify-between"><span className="text-xs font-semibold">Notifications</span><button className="text-xs text-foreground/60 hover:text-foreground" onClick={() => readAll.mutate()}>Mark all read</button></div>
          <div className="max-h-80 space-y-1 overflow-y-auto">
            {!notifications.data?.notifications.length ? <div className="p-3 text-center text-xs text-foreground/60">Nothing yet.</div>
              : notifications.data.notifications.slice(0, 20).map(n => (
                <div key={n.id} className={cn("rounded-md p-2 text-xs", n.status === "unread" ? "bg-control/60" : "")}>
                  <div className="font-medium">{n.title}</div><div className="text-foreground/60">{n.body}</div><div className="mt-0.5 text-[10px] text-foreground/60">{relativeTime(n.createdAt)}</div>
                </div>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
