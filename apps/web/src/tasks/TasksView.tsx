import * as Dialog from "@radix-ui/react-dialog";
import { ChevronDown, MessageSquare, Play, RotateCcw, X } from "lucide-react";
import { MarkdownMessage } from "@/components/ChatPresentation";
import { TaskSessionPopup } from "./TaskSessionPopup";
import { useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { Task, TaskStatus, Project, TaskExecution } from "@luma/shared";
import { taskApi } from "./api";
import { StatusBadge, PriorityBadge, TASK_STATUSES, KANBAN_COLUMNS, PRIORITIES, relativeTime, Empty, SectionTitle } from "./shared";

export function TasksView({ projectId, projects }: { projectId: string; projects: Project[] }): JSX.Element {
  const client = useQueryClient();
  const [view, setView] = useState<"table" | "kanban">("kanban");
  const [statusFilter, setStatusFilter] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<{ id: string; projectId: string } | null>(null);
  const [creating, setCreating] = useState(false);

  const params: Record<string, string> = { includeCancelled: "1" };
  if (statusFilter) params.status = statusFilter;
  if (query) params.q = query;
  const tasks = useQuery({ queryKey: ["tasks", "list", projectId, params], queryFn: ({ signal }) => taskApi.listTasks(projectId, params, signal) });
  const projectNames = !projectId ? Object.fromEntries(projects.map(p => [p.id, p.name])) : undefined;
  const invalidate = () => client.invalidateQueries({ queryKey: ["tasks"] });

  return (
    <div>
      <SectionTitle title="Tasks" actions={
        <div className="flex items-center gap-2">
          <div className="flex rounded-md border border-card-border">
            {(["table", "kanban"] as const).map(v => (
              <button key={v} aria-pressed={view === v} onClick={() => setView(v)} className={cn("px-3 py-1 text-xs capitalize", view === v ? "bg-control-hover text-foreground" : "text-foreground/60")}>{v}</button>
            ))}
          </div>
          <Button size="sm" onClick={() => setCreating(true)}>New task</Button>
        </div>
      } />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search title/spec…" className="h-8 w-full rounded-md sm:w-56 border border-card-border bg-control px-2 text-sm" />
        <select aria-label="Task status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="h-8 rounded-md border border-card-border bg-control px-2 text-sm">
          <option value="">All statuses</option>
          {TASK_STATUSES.map(s => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
        </select>
      </div>

      {creating && <CreateTask projectId={projectId} projects={projects} onDone={() => { setCreating(false); invalidate(); }} />}

      {tasks.isLoading ? <Empty>Loading…</Empty>
        : tasks.isError ? <Empty><span role="alert">Could not load tasks: {(tasks.error as Error).message}</span><Button size="sm" variant="ghost" onClick={() => void tasks.refetch()}>Retry</Button></Empty>
        : !tasks.data?.length ? <Empty>No tasks yet. Create one to get started.</Empty>
        : view === "table"
          ? <TaskTable tasks={tasks.data} projectNames={projectNames} onOpen={setSelected} />
          : <Kanban tasks={tasks.data} projectNames={projectNames} onOpen={setSelected} />}

      {selected && <TaskDetail key={selected.id} projectName={projects.find(p => p.id === selected.projectId)?.name} projectId={selected.projectId} taskId={selected.id} onClose={() => setSelected(null)} onChanged={invalidate} />}
    </div>
  );
}

function TaskTable({ tasks, onOpen, projectNames }: { tasks: Task[]; onOpen: (task: Task) => void; projectNames?: Record<string, string> }): JSX.Element {
  return (
    <Card>
      <table className="w-full text-sm">
        <thead className="border-b border-card-border text-left text-xs text-foreground/60">
          <tr><th scope="col" className="px-3 py-2">#</th>{projectNames ? <th scope="col" className="px-3 py-2">Project</th> : null}<th scope="col" className="px-3 py-2">Title</th><th scope="col" className="px-3 py-2">Priority</th><th scope="col" className="px-3 py-2">Status</th><th scope="col" className="px-3 py-2">Runner</th><th scope="col" className="px-3 py-2">Progress</th><th scope="col" className="px-3 py-2">Updated</th></tr>
        </thead>
        <tbody>
          {tasks.map(t => (
            <tr key={t.id} tabIndex={0} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(t); } }} onClick={() => onOpen(t)} className="cursor-pointer border-b border-card-border/60 hover:bg-control-hover/50">
              <td className="px-3 py-2 font-mono text-xs text-foreground/60">{t.seq}</td>
              {projectNames ? <td className="px-3 py-2 text-xs text-foreground/60">{projectNames[t.projectId] || t.projectId}</td> : null}
              <td className="px-3 py-2 font-medium">{t.title}{t.blocker ? <span className="ml-2 text-xs text-danger-fg">⚠ {t.blocker}</span> : null}</td>
              <td className="px-3 py-2"><PriorityBadge priority={t.priority} /></td>
              <td className="px-3 py-2"><StatusBadge status={t.status} /></td>
              <td className="px-3 py-2 text-xs text-foreground/60">{t.assignedRunner}</td>
              <td className="px-3 py-2"><div className="h-1.5 w-20 rounded-full bg-control"><div className="h-full rounded-full bg-brand" style={{ width: `${t.progress}%` }} /></div></td>
              <td className="px-3 py-2 text-xs text-foreground/60">{relativeTime(t.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function Kanban({ tasks, onOpen, projectNames }: { tasks: Task[]; onOpen: (task: Task) => void; projectNames?: Record<string, string> }): JSX.Element {
  return (
    <div aria-label="Task Kanban board" className="flex gap-3 overflow-x-auto pb-2">
      {KANBAN_COLUMNS.map(col => {
        const items = tasks.filter(t => t.status === col);
        return (
          <div key={col} className="w-52 shrink-0 sm:w-60">
            <div className="mb-2 flex items-center justify-between"><StatusBadge status={col} /><span className="text-xs text-foreground/60">{items.length}</span></div>
            <div className="space-y-2">
              {items.map(t => (
                <Card key={t.id} role="button" tabIndex={0} className="cursor-pointer hover:border-foreground/30 focus-visible:outline focus-visible:outline-brand" onClick={() => onOpen(t)} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(t); } }}>
                  <CardContent className="p-2.5">
                    <div className="mb-1 flex items-center justify-between"><span className="font-mono text-[10px] text-foreground/60">#{t.seq}</span><PriorityBadge priority={t.priority} /></div>
                    <div className="text-sm font-medium leading-snug">{t.title}</div>
                    {projectNames ? <div className="mt-1 text-xs text-foreground/60">{projectNames[t.projectId] || t.projectId}</div> : null}
                    {t.blocker ? <div className="mt-1 text-xs text-danger-fg">⚠ {t.blocker}</div> : null}
                  </CardContent>
                </Card>
              ))}
              {!items.length && <div className="rounded-md border border-dashed border-card-border/60 p-3 text-center text-[11px] text-foreground/60">—</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const RUNNERS = ["auto", "claude", "codex", "cursor"] as const;
const GENERIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const selectCls = "h-8 rounded-md border border-card-border bg-control px-2 text-sm";

// Model + reasoning-effort pickers that mirror the app's "new session" controls: real per-runner
// models from /api/models, with the effort list driven by the selected model's supported efforts.
function ModelEffortPicker({ runner, model, effort, onModel, onEffort }: { runner: string; model: string; effort: string; onModel: (v: string) => void; onEffort: (v: string) => void }): JSX.Element {
  const catalogs = useQuery({ queryKey: ["tasks", "models"], queryFn: taskApi.modelCatalogs, staleTime: 300_000 });
  const catalogRunner = runner === "claude" || runner === "codex";
  const models = catalogRunner ? (catalogs.data?.[runner]?.models ?? []) : [];
  const selected = models.find(m => m.id === model);
  const efforts = catalogRunner
    ? (selected && selected.supportsEffort === false ? [] : (selected?.supportedEfforts ?? GENERIC_EFFORTS))
    : GENERIC_EFFORTS;
  return (
    <>
      {catalogRunner ? (
        <label className="flex items-center gap-1 text-xs text-foreground/60">Model
          <select value={model} onChange={e => onModel(e.target.value)} className={selectCls}>
            <option value="">(runner default)</option>
            {models.map(m => <option key={m.id} value={m.id}>{m.displayName || m.id}</option>)}
            {model && !selected ? <option value={model}>{model} (custom)</option> : null}
          </select>
        </label>
      ) : runner === "auto" ? (
        <span className="text-xs text-foreground/60">Model: chosen by the selected runner</span>
      ) : (
        <input value={model} onChange={e => onModel(e.target.value)} placeholder="model (blank = default)" className="h-8 w-52 rounded-md border border-card-border bg-control px-2 text-sm" />
      )}
      {efforts.length > 0 && (
        <label className="flex items-center gap-1 text-xs text-foreground/60">Effort
          <select value={effort} onChange={e => onEffort(e.target.value)} className={selectCls}>
            <option value="">default</option>
            {efforts.map(x => <option key={x} value={x}>{x}</option>)}
          </select>
        </label>
      )}
    </>
  );
}

function CreateTask({ projectId, projects, onDone }: { projectId: string; projects: Project[]; onDone: () => void }): JSX.Element {
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState("P2");
  const [spec, setSpec] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [runner, setRunner] = useState("auto");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [targetProject, setTargetProject] = useState(projectId);
  const create = useMutation({
    mutationFn: () => taskApi.createTask(targetProject, { title, priority: priority as never, spec, systemPrompt, assignedRunner: runner as never, model, reasoningEffort: effort }),
    onSuccess: onDone,
  });
  return (
    <Card className="mb-3">
      <CardContent className="space-y-2">
        {!projectId ? <label className="flex items-center gap-2 text-xs text-foreground/60">Project<select aria-label="New task project" value={targetProject} onChange={e => setTargetProject(e.target.value)} className={selectCls}><option value="">Choose project…</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label> : null}
        <input autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="Task title" className="h-9 w-full rounded-md border border-card-border bg-control px-2 text-sm" />
        <textarea value={spec} onChange={e => setSpec(e.target.value)} placeholder="Specification (Markdown)…" rows={3} className="w-full rounded-md border border-card-border bg-control px-2 py-1.5 text-sm" />
        <textarea value={systemPrompt} onChange={e => setSystemPrompt(e.target.value)} placeholder="System prompt (optional) — sent to the session before the spec" rows={2} className="w-full rounded-md border border-card-border bg-control px-2 py-1.5 text-sm" />
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs text-foreground/60">Priority
            <select value={priority} onChange={e => setPriority(e.target.value)} className={selectCls}>{PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}</select></label>
          <label className="flex items-center gap-1 text-xs text-foreground/60">Runner
            <select value={runner} onChange={e => { setRunner(e.target.value); setModel(""); }} className={selectCls}>{RUNNERS.map(r => <option key={r} value={r}>{r}</option>)}</select></label>
          <ModelEffortPicker runner={runner} model={model} effort={effort} onModel={setModel} onEffort={setEffort} />
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={!targetProject || !title.trim() || create.isPending} onClick={() => create.mutate()}>Create</Button>
          <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
          {create.isError && <span className="text-xs text-danger-fg">{(create.error as Error).message}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function TaskDetail({ projectId, taskId, projectName, onClose, onChanged }: { projectId: string; taskId: string; projectName?: string; onClose: () => void; onChanged: () => void }): JSX.Element {
  const client = useQueryClient();
  const returnFocus = useRef(document.activeElement as HTMLElement | null);
  const sessionButton = useRef<HTMLButtonElement>(null);
  const task = useQuery({ queryKey: ["tasks", "detail", projectId, taskId], queryFn: () => taskApi.getTask(projectId, taskId) });
  const history = useQuery({ queryKey: ["tasks", "history", projectId, taskId], queryFn: () => taskApi.taskHistory(projectId, taskId) });
  const executions = useQuery({ queryKey: ["tasks", "latest-execution", projectId, taskId], queryFn: () => taskApi.listExecutions({ projectId, taskId, limit: "1" }), refetchInterval: 5000 });
  const latest = executions.data?.[0];
  const active = latest?.status === "running" || latest?.status === "queued";
  const [sessionExecution, setSessionExecution] = useState<TaskExecution | null>(null);
  const [status, setStatus] = useState<TaskStatus | "">("");
  const refresh = () => { client.invalidateQueries({ queryKey: ["tasks"] }); onChanged(); };
  const setStatusM = useMutation({ mutationFn: (s: TaskStatus) => taskApi.updateTaskStatus(projectId, taskId, s, "Set from task details"), onSuccess: () => { setStatus(""); refresh(); } });
  const runNow = useMutation({ mutationFn: async () => {
    if (task.data?.status !== "READY") await taskApi.updateTaskStatus(projectId, taskId, "READY", "Rerun requested from task details");
    return taskApi.runTaskNow(projectId, taskId);
  }, onSuccess: refresh });
  const t = task.data;
  const update = history.data?.[0];
  const busy = setStatusM.isPending || runNow.isPending;
  const friendly = (value: string) => value.toLowerCase().replace(/_/g, " ").replace(/^./, char => char.toUpperCase());
  const progress = Math.min(100, Math.max(0, t?.progress || 0));
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content onCloseAutoFocus={event => { event.preventDefault(); if (returnFocus.current?.isConnected) returnFocus.current.focus(); }} className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col bg-surface-1 shadow-xl outline-none">
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-card-border px-5 py-4 sm:px-6">
            <div className="min-w-0">
              <Dialog.Title className="break-words text-xl font-semibold leading-snug">{t?.title || "Task details"}</Dialog.Title>
              <Dialog.Description className="mt-1 text-sm text-foreground/60">{projectName || "Task"}{t ? ` · #${t.seq}` : ""}</Dialog.Description>
            </div>
            <Dialog.Close asChild><Button type="button" size="sm" variant="ghost" aria-label="Close task"><X className="h-4 w-4" /></Button></Dialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">
            {task.isError ? <div role="alert" className="space-y-3 text-sm"><p>Could not load this task.</p><Button size="sm" onClick={() => void task.refetch()}>Try again</Button></div> : !t ? <div className="space-y-4" aria-label="Loading task"><div className="h-6 w-32 rounded bg-control" /><div className="h-20 rounded bg-control" /></div> : <>
              <div className="flex flex-wrap items-center gap-2"><StatusBadge status={t.status} label={t.status === "NEEDS_HUMAN_REVIEW" ? "Needs review" : friendly(t.status)} /><PriorityBadge priority={t.priority} />{t.reviewStatus !== "NONE" ? <span className="text-xs text-foreground/60">Review: {friendly(t.reviewStatus)}</span> : null}{t.deploymentStatus !== "NONE" ? <span className="text-xs text-foreground/60">Deployment: {friendly(t.deploymentStatus)}</span> : null}</div>
              <div className="mt-4 flex items-center gap-3"><div className="h-1.5 flex-1 overflow-hidden rounded-full bg-control" role="progressbar" aria-label="Task progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><div className="h-full bg-brand" style={{ width: `${progress}%` }} /></div><span className="text-xs tabular-nums text-foreground/60">{progress}%</span></div>
              <div className="mt-5 flex flex-wrap gap-2">
                <Button ref={sessionButton} type="button" size="sm" disabled={!latest || (!latest.sessionId && !latest.runId)} onClick={() => latest && setSessionExecution(latest)}><MessageSquare className="mr-1.5 h-4 w-4" />Open session</Button>
                <Button type="button" size="sm" variant="soft" disabled={busy || active || executions.isLoading || executions.isError} onClick={() => runNow.mutate()}><Play className="mr-1.5 h-4 w-4" />{runNow.isPending ? "Starting…" : active ? "Running" : latest ? "Run again" : "Run now"}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || t.status === "READY"} onClick={() => setStatusM.mutate("READY")}><RotateCcw className="mr-1.5 h-4 w-4" />Return to Ready</Button>
              </div>
              {executions.isError ? <p role="alert" className="mt-2 text-xs text-danger-fg">Could not load the latest session. <button type="button" onClick={() => void executions.refetch()} className="underline underline-offset-2">Try again</button></p> : !executions.isLoading && !latest ? <p className="mt-2 text-xs text-foreground/60">Run this task to create its first session.</p> : null}
              {t.status === "READY" && active ? <p className="mt-2 text-xs text-foreground/60">The current run continues. The next run waits until it finishes.</p> : null}
              {(setStatusM.isError || runNow.isError) ? <p role="alert" className="mt-3 text-sm text-danger-fg">{((setStatusM.error || runNow.error) as Error)?.message}</p> : null}
              {t.blocker ? <p className="mt-4 rounded-md bg-danger-bg p-3 text-sm text-danger-fg"><strong>Blocked:</strong> {t.blocker}</p> : null}
              {update?.note ? <section className="mt-6"><div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-sm font-semibold">{update.kind === "result" ? "Latest result" : "Latest update"}</h3><span className="text-xs text-foreground/60">{relativeTime(update.createdAt)}</span></div><div className="max-h-64 overflow-auto break-words text-sm leading-relaxed text-foreground/85"><MarkdownMessage text={update.note} allowImages={false} allowLocalFiles={false} /></div></section> : null}
              <section className="mt-6"><h3 className="mb-2 text-sm font-semibold">Task instructions</h3><div className="break-words text-sm leading-relaxed text-foreground/85"><MarkdownMessage text={t.spec || t.description || "No instructions have been added."} allowImages={false} allowLocalFiles={false} /></div></section>
              {t.acceptanceCriteria ? <DetailSection title="Acceptance criteria"><MarkdownMessage text={t.acceptanceCriteria} allowImages={false} allowLocalFiles={false} /></DetailSection> : null}
              <DetailSection title="Change status"><div className="flex flex-wrap items-center gap-2"><label className="sr-only" htmlFor="task-detail-status">Task status</label><select id="task-detail-status" value={status} onChange={e => setStatus(e.target.value as TaskStatus)} className={selectCls}><option value="">Choose status…</option>{TASK_STATUSES.map(s => <option key={s} value={s}>{friendly(s)}</option>)}</select><Button type="button" size="sm" disabled={!status || busy} onClick={() => status && setStatusM.mutate(status)}>Apply</Button></div></DetailSection>
              <DetailSection title="Execution settings"><ExecutionSettings projectId={projectId} task={t} onSaved={refresh} /></DetailSection>
              <DetailSection title={`Activity history${history.data?.length ? ` (${history.data.length})` : ""}`}>
                {history.isError ? <div role="alert">Could not load activity. <button type="button" className="underline" onClick={() => void history.refetch()}>Try again</button></div> : history.isLoading ? <p>Loading activity…</p> : <ol className="space-y-4">{(history.data ?? []).map(h => <li key={h.id}><div className="mb-1 flex flex-wrap justify-between gap-2 text-xs text-foreground/60"><span>{h.kind === "status" ? friendly(h.toStatus) : friendly(h.kind)} · {h.actor.kind === "session" ? "AI" : "You"}</span><span>{relativeTime(h.createdAt)}</span></div><p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{h.note || friendly(h.toStatus)}</p></li>)}</ol>}
                {!history.isLoading && !history.isError && !history.data?.length ? <p>No activity yet.</p> : null}
              </DetailSection>
            </>}
          </div>
          {sessionExecution ? <TaskSessionPopup execution={sessionExecution} taskTitle={t?.title || "Task session"} onClose={() => { setSessionExecution(null); requestAnimationFrame(() => sessionButton.current?.focus()); }} /> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }): JSX.Element {
  return <details className="group/detail mt-5 border-t border-card-border pt-4"><summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded py-1 text-sm font-medium focus-visible:outline focus-visible:outline-brand [&::-webkit-details-marker]:hidden">{title}<ChevronDown className="h-4 w-4 shrink-0 text-foreground/60 transition-transform group-open/detail:rotate-180" /></summary><div className="mt-3 text-sm text-foreground/85">{children}</div></details>;
}

function ExecutionSettings({ projectId, task, onSaved }: { projectId: string; task: Task; onSaved: () => void }): JSX.Element {
  const [runner, setRunner] = useState(task.assignedRunner);
  const [model, setModel] = useState(task.model);
  const [effort, setEffort] = useState(task.reasoningEffort);
  const [systemPrompt, setSystemPrompt] = useState(task.systemPrompt);
  const dirty = runner !== task.assignedRunner || model !== task.model || effort !== task.reasoningEffort || systemPrompt !== task.systemPrompt;
  const save = useMutation({
    mutationFn: () => taskApi.updateTask(projectId, task.id, {
      title: task.title, description: task.description, spec: task.spec, acceptanceCriteria: task.acceptanceCriteria,
      systemPrompt, priority: task.priority, repositoryId: task.repositoryId, assignedRunner: runner, model, reasoningEffort: effort,
      executionEnvironment: task.executionEnvironment, scheduledStartAt: task.scheduledStartAt, deadlineAt: task.deadlineAt,
      maxExecutionMs: task.maxExecutionMs, maxAttempts: task.maxAttempts, requiresHumanReview: task.requiresHumanReview,
      requiresDeployment: task.requiresDeployment, dependencies: task.dependencies,
      expectedRevision: task.revision, reason: "Updated execution settings",
    }),
    onSuccess: onSaved,
  });
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1 text-xs text-foreground/60">Runner
          <select value={runner} onChange={e => { setRunner(e.target.value as Task["assignedRunner"]); setModel(""); }} className={selectCls}>{RUNNERS.map(r => <option key={r} value={r}>{r}</option>)}</select></label>
        <ModelEffortPicker runner={runner} model={model} effort={effort} onModel={setModel} onEffort={setEffort} />
      </div>
      <textarea value={systemPrompt} onChange={e => setSystemPrompt(e.target.value)} placeholder="System prompt (optional) — sent to the session before the spec" rows={2} className="mt-2 w-full rounded-md border border-card-border bg-control px-2 py-1.5 text-sm" />
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>Save</Button>
        {save.isError && <span className="text-xs text-danger-fg">{(save.error as Error).message}</span>}
      </div>
    </div>
  );
}
