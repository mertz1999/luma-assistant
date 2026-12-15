import * as Dialog from "@radix-ui/react-dialog";
import { Check, ChevronDown, MessageSquare, Play, RotateCcw, X } from "lucide-react";
import { MarkdownMessage } from "@/components/ChatPresentation";
import { TaskSessionPopup } from "./TaskSessionPopup";
import { useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { Task, Project, TaskExecution } from "@luma/shared";
import { TASK_STAGES, getTaskStage, taskStageDetail, type TaskStage } from "@luma/shared";
import { taskApi } from "./api";
import { PriorityBadge, PRIORITIES, relativeTime, Empty, SectionTitle } from "./shared";

const stageTone: Record<TaskStage, string> = { todo: "text-foreground/70", working: "text-brand", "needs-you": "text-accent", done: "text-emerald-600" };
function StageBadge({ task, active = false }: { task: Task; active?: boolean }): JSX.Element {
  const stage = getTaskStage(task, active);
  return <span className={cn("rounded-full border border-current/30 px-2 py-0.5 text-xs", stage ? stageTone[stage] : "text-foreground/60")}>{TASK_STAGES.find(item => item.id === stage)?.label || "Archived"}</span>;
}

export function TasksView({ projectId, projects }: { projectId: string; projects: Project[] }): JSX.Element {
  const client = useQueryClient();
  const [view, setView] = useState<"table" | "kanban">("kanban");
  const [stageFilter, setStageFilter] = useState<TaskStage | "" | "archived">("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<{ id: string; projectId: string } | null>(null);
  const [creating, setCreating] = useState(false);

  const params: Record<string, string> = stageFilter === "archived" ? { includeArchived: "1", includeCancelled: "1" } : {};
  if (query) params.q = query;
  const tasks = useQuery({ queryKey: ["tasks", "list", projectId, params], queryFn: ({ signal }) => taskApi.listTasks(projectId, params, signal) });
  const workers = useQuery({ queryKey: ["tasks", "orch"], queryFn: taskApi.orchestratorConfig, refetchInterval: 5000 });
  const activeIds = new Set(workers.data?.active.map(execution => execution.taskId));
  const visible = (tasks.data ?? []).filter(task => {
    const stage = getTaskStage(task, activeIds.has(task.id));
    return stageFilter === "archived" ? stage === null : stage !== null && (!stageFilter || stage === stageFilter);
  });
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
        <input aria-label="Search tasks" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search tasks…" className="h-9 w-full rounded-md sm:w-56 border border-card-border bg-control px-3 text-sm" />
        <select aria-label="Task stage" value={stageFilter} onChange={e => setStageFilter(e.target.value as typeof stageFilter)} className="h-9 rounded-md border border-card-border bg-control px-3 text-sm">
          <option value="">All stages</option>
          {TASK_STAGES.map(stage => <option key={stage.id} value={stage.id}>{stage.label}</option>)}
          <option value="archived">Archived / cancelled</option>
        </select>
      </div>

      {creating && <CreateTask projectId={projectId} projects={projects} onDone={() => { setCreating(false); invalidate(); }} />}

      {tasks.isLoading ? <Empty>Loading…</Empty>
        : tasks.isError ? <Empty><span role="alert">Could not load tasks: {(tasks.error as Error).message}</span><Button size="sm" variant="ghost" onClick={() => void tasks.refetch()}>Retry</Button></Empty>
        : view === "table" || stageFilter === "archived"
          ? visible.length ? <TaskTable tasks={visible} activeIds={activeIds} projectNames={projectNames} onOpen={setSelected} /> : <Empty>No tasks match this view.</Empty>
          : <Kanban tasks={visible} stageFilter={stageFilter || undefined} activeIds={activeIds} projectNames={projectNames} onOpen={setSelected} />}

      {selected && <TaskDetail key={selected.id} projectName={projects.find(p => p.id === selected.projectId)?.name} projectId={selected.projectId} taskId={selected.id} onClose={() => setSelected(null)} onChanged={invalidate} />}
    </div>
  );
}

function TaskTable({ tasks, onOpen, projectNames, activeIds }: { tasks: Task[]; onOpen: (task: Task) => void; projectNames?: Record<string, string>; activeIds: Set<string> }): JSX.Element {
  return (
    <Card className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-card-border text-left text-xs text-foreground/60">
          <tr><th scope="col" className="px-3 py-2">#</th>{projectNames ? <th scope="col" className="px-3 py-2">Project</th> : null}<th scope="col" className="px-3 py-2">Task</th><th scope="col" className="px-3 py-2">Priority</th><th scope="col" className="px-3 py-2">Stage</th><th scope="col" className="px-3 py-2">Updated</th></tr>
        </thead>
        <tbody>
          {tasks.map(t => (
            <tr key={t.id} tabIndex={0} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(t); } }} onClick={() => onOpen(t)} className="cursor-pointer border-b border-card-border/60 hover:bg-control-hover/50">
              <td className="px-3 py-2 font-mono text-xs text-foreground/60">{t.seq}</td>
              {projectNames ? <td className="px-3 py-2 text-xs text-foreground/60">{projectNames[t.projectId] || t.projectId}</td> : null}
              <td className="px-3 py-2 font-medium">{t.title}{t.blocker ? <span className="ml-2 text-xs text-danger-fg">⚠ {t.blocker}</span> : null}</td>
              <td className="px-3 py-2"><PriorityBadge priority={t.priority} /></td>
              <td className="px-3 py-2"><StageBadge task={t} active={activeIds.has(t.id)} /><div className="mt-1 text-xs text-foreground/60">{taskStageDetail(t, activeIds.has(t.id))}</div></td>
              <td className="px-3 py-2 text-xs text-foreground/60">{relativeTime(t.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function Kanban({ tasks, onOpen, projectNames, activeIds, stageFilter }: { tasks: Task[]; onOpen: (task: Task) => void; projectNames?: Record<string, string>; activeIds: Set<string>; stageFilter?: TaskStage | "archived" }): JSX.Element {
  return (
    <div aria-label="Task Kanban board" className={cn("grid grid-cols-1 gap-4", stageFilter ? "max-w-xl" : "min-[560px]:grid-cols-2 xl:grid-cols-4")}>
      {TASK_STAGES.filter(stage => !stageFilter || stage.id === stageFilter).map(stage => {
        const items = tasks.filter(t => getTaskStage(t, activeIds.has(t.id)) === stage.id);
        return (
          <section key={stage.id} aria-label={`${stage.label} tasks`} className="min-w-0">
            <div className="mb-3 flex items-center justify-between gap-2"><h2 className={cn("text-sm font-semibold", stageTone[stage.id])}>{stage.label}</h2><span className="text-xs tabular-nums text-foreground/60">{items.length}</span></div>
            <div className="space-y-2">
              {items.map(t => (
                <Card key={t.id} role="button" tabIndex={0} className="cursor-pointer hover:border-foreground/30 focus-visible:outline focus-visible:outline-brand" onClick={() => onOpen(t)} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(t); } }}>
                  <CardContent className="p-2.5">
                    <div className="mb-1 flex items-center justify-between"><span className="font-mono text-[10px] text-foreground/60">#{t.seq}</span><PriorityBadge priority={t.priority} /></div>
                    <div className="break-words text-sm font-medium leading-snug">{t.title}</div>
                    {projectNames ? <div className="mt-1 text-xs text-foreground/60">{projectNames[t.projectId] || t.projectId}</div> : null}
                    {t.blocker ? <div className="mt-1 text-xs text-danger-fg">⚠ {t.blocker}</div> : null}
                    <div className="mt-2 text-xs text-foreground/70">{taskStageDetail(t, activeIds.has(t.id))}</div>
                  </CardContent>
                </Card>
              ))}
              {!items.length && <p className="py-3 text-xs text-foreground/60">No tasks</p>}
            </div>
          </section>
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
  const [criteria, setCriteria] = useState("");
  const [requiresReview, setRequiresReview] = useState(false);
  const [requiresDeployment, setRequiresDeployment] = useState(false);
  const [runner, setRunner] = useState("auto");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [targetProject, setTargetProject] = useState(projectId);
  const create = useMutation({
    mutationFn: () => taskApi.createTask(targetProject, { title, priority: priority as never, spec, systemPrompt, acceptanceCriteria: criteria, requiresHumanReview: requiresReview, requiresDeployment, assignedRunner: runner as never, model, reasoningEffort: effort }),
    onSuccess: onDone,
  });
  return (
    <Card className="mb-3">
      <CardContent className="space-y-2">
        {!projectId ? <label className="flex items-center gap-2 text-xs text-foreground/60">Project<select aria-label="New task project" value={targetProject} onChange={e => setTargetProject(e.target.value)} className={selectCls}><option value="">Choose project…</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label> : null}
        <label className="block space-y-1 text-sm"><span>Task title</span><input autoFocus value={title} onChange={e => setTitle(e.target.value)} className="h-9 w-full rounded-md border border-card-border bg-control px-3 text-sm" /></label>
        <label className="block space-y-1 text-sm"><span>What should Luma do?</span><textarea value={spec} onChange={e => setSpec(e.target.value)} placeholder="Describe the result you want…" rows={4} className="w-full rounded-md border border-card-border bg-control px-3 py-2 text-sm" /></label>
        <DetailSection title="Advanced options">
        <label className="block space-y-1 text-sm"><span>Extra instructions</span><textarea value={systemPrompt} onChange={e => setSystemPrompt(e.target.value)} rows={2} className="w-full rounded-md border border-card-border bg-control px-3 py-2 text-sm" /></label>
        <p className="my-2 text-xs text-foreground/60">Sent first, followed by your task instructions and automatic progress guidance.</p>
        <label className="mb-3 block space-y-1 text-sm"><span>Acceptance criteria</span><textarea value={criteria} onChange={e => setCriteria(e.target.value)} rows={2} className="w-full rounded-md border border-card-border bg-control px-3 py-2 text-sm" /></label>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs text-foreground/60">Priority
            <select value={priority} onChange={e => setPriority(e.target.value)} className={selectCls}>{PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}</select></label>
          <label className="flex items-center gap-1 text-xs text-foreground/60">Runner
            <select value={runner} onChange={e => { setRunner(e.target.value); setModel(""); }} className={selectCls}>{RUNNERS.map(r => <option key={r} value={r}>{r}</option>)}</select></label>
          <ModelEffortPicker runner={runner} model={model} effort={effort} onModel={setModel} onEffort={setEffort} />
        </div>
        <div className="mt-3 space-y-2 text-sm"><label className="flex items-center gap-2"><input type="checkbox" checked={requiresReview} onChange={e => setRequiresReview(e.target.checked)} />Require my review before completion</label><label className="flex items-center gap-2"><input type="checkbox" checked={requiresDeployment} onChange={e => setRequiresDeployment(e.target.checked)} />Deployment is part of this task</label></div>
        </DetailSection>
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={!targetProject || !title.trim() || create.isPending} onClick={() => create.mutate()}>Create task</Button>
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
  const [reviewOpen, setReviewOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const refresh = () => { client.invalidateQueries({ queryKey: ["tasks"] }); onChanged(); };
  const setStatusM = useMutation({ mutationFn: () => taskApi.updateTaskStatus(projectId, taskId, "READY", "Next attempt requested from task details; current execution is preserved."), onSuccess: refresh });
  const runNow = useMutation({ mutationFn: (restart: boolean) => taskApi.runTaskNow(projectId, taskId, { restart }), onSuccess: refresh, onError: refresh });
  const review = useMutation({ mutationFn: async (decision: "APPROVED" | "CHANGES_REQUESTED") => {
    if (!task.data) throw new Error("Refresh the task before reviewing.");
    await taskApi.reviewDecision(projectId, taskId, decision, feedback, true, task.data.revision);
    if (decision === "CHANGES_REQUESTED") await taskApi.runTaskNow(projectId, taskId);
  }, onSuccess: () => { setReviewOpen(false); setFeedback(""); refresh(); }, onError: refresh });
  const t = task.data;
  const update = history.data?.find(event => event.kind === "result") || history.data?.[0];
  const busy = setStatusM.isPending || runNow.isPending || review.isPending;
  const friendly = (value: string) => value.toLowerCase().replace(/_/g, " ").replace(/^./, char => char.toUpperCase());
  const progress = Math.min(100, Math.max(0, t?.progress || 0));
  const stage = t ? getTaskStage(t, active) : null;
  const needsReview = !!t && stage === "needs-you" && ["NEEDS_HUMAN_REVIEW", "TESTING", "AI_REVIEW", "COMPLETED", "DEPLOYED"].includes(t.status) && (t.status === "NEEDS_HUMAN_REVIEW" || t.reviewStatus === "REQUESTED" || t.requiresHumanReview && t.reviewStatus !== "APPROVED");
  const continuing = !!t && (t.status === "CHANGES_REQUESTED" || t.reviewStatus === "APPROVED" && t.requiresDeployment && t.deploymentStatus !== "DEPLOYED");
  const canRun = !busy && !active && !executions.isLoading && !executions.isError;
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
              <div className="flex flex-wrap items-center gap-2"><StageBadge task={t} active={active} /><PriorityBadge priority={t.priority} />{t.deploymentStatus !== "NONE" ? <span className="text-xs text-foreground/70">Deployment: {friendly(t.deploymentStatus)}</span> : null}</div>
              <p role="status" className="mt-3 text-sm text-foreground/80">{taskStageDetail(t, active)}</p>
              {stage === "working" && progress > 0 && progress < 100 ? <div className="mt-3 flex items-center gap-3"><div className="h-1.5 flex-1 overflow-hidden rounded-full bg-control" role="progressbar" aria-label="Work progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><div className="h-full bg-brand" style={{ width: `${progress}%` }} /></div><span className="text-xs tabular-nums text-foreground/60">{progress}%</span></div> : null}
              <div className="mt-5 flex flex-wrap gap-2">
                {needsReview ? <Button type="button" size="sm" onClick={() => setReviewOpen(open => !open)}><Check className="mr-1.5 h-4 w-4" />Review result</Button> : stage !== "working" ? <Button type="button" size="sm" disabled={!canRun} onClick={() => runNow.mutate(!continuing)}><Play className="mr-1.5 h-4 w-4" />{runNow.isPending ? "Starting…" : continuing ? "Continue" : stage === "done" || stage === null ? "Run again" : stage === "needs-you" ? t.status === "BLOCKED" ? "Try again" : "Retry" : "Start"}</Button> : null}
                {latest?.sessionId || latest?.runId ? <Button ref={sessionButton} type="button" size="sm" variant={stage === "working" ? "primary" : "soft"} onClick={() => latest && setSessionExecution(latest)}><MessageSquare className="mr-1.5 h-4 w-4" />Open session</Button> : null}
              </div>
              {executions.isError ? <p role="alert" className="mt-2 text-xs text-danger-fg">Could not load the latest session. <button type="button" onClick={() => void executions.refetch()} className="underline underline-offset-2">Try again</button></p> : !executions.isLoading && !latest && stage === "todo" ? <p className="mt-2 text-xs text-foreground/60">Start this task to open its first session.</p> : null}
              {t.status === "READY" && active ? <p className="mt-2 text-xs text-foreground/60">The current run continues. The next run waits until it finishes.</p> : null}
              {(setStatusM.isError || runNow.isError || review.isError) ? <p role="alert" className="mt-3 text-sm text-danger-fg">{((setStatusM.error || runNow.error || review.error) as Error)?.message}</p> : null}
              {t.blocker ? <p className="mt-4 rounded-md bg-danger-bg p-3 text-sm text-danger-fg"><strong>Blocked:</strong> {t.blocker}</p> : null}
              {update?.note ? <section className="mt-6"><div className="mb-2 flex items-center justify-between gap-2"><h3 className="text-sm font-semibold">{latest?.startedAt && update.createdAt < latest.startedAt ? "Previous result" : update.kind === "result" ? "Latest result" : "Latest update"}</h3><span className="text-xs text-foreground/60">{relativeTime(update.createdAt)}</span></div><div className="break-words text-sm leading-relaxed text-foreground/85"><MarkdownMessage text={update.note} allowImages={false} allowLocalFiles={false} /></div></section> : null}
              {reviewOpen && needsReview ? <section aria-label="Review result" className="mt-5 space-y-3 border-t border-card-border pt-4"><p className="text-sm">Review the result above before approving.{t.requiresDeployment && t.deploymentStatus !== "DEPLOYED" ? " Approval allows the task to continue; deployment still needs to be completed and verified." : " Approving marks this task Done."}</p><label className="block space-y-1 text-sm"><span>Feedback or requested changes</span><textarea value={feedback} onChange={event => setFeedback(event.target.value)} maxLength={4000} rows={3} className="w-full rounded-md border border-card-border bg-control p-3" /></label><div className="flex flex-wrap gap-2"><Button size="sm" disabled={busy || active} onClick={() => review.mutate("APPROVED")}>Approve result</Button><Button size="sm" variant="soft" disabled={busy || active || !feedback.trim()} onClick={() => review.mutate("CHANGES_REQUESTED")}>Request changes</Button></div>{active ? <p className="text-xs text-foreground/70">The current run is finishing. Review actions will be available when it finishes.</p> : null}</section> : null}
              <section className="mt-6"><h3 className="mb-2 text-sm font-semibold">Task instructions</h3><div className="break-words text-sm leading-relaxed text-foreground/85"><MarkdownMessage text={t.spec || t.description || "No instructions have been added."} allowImages={false} allowLocalFiles={false} /></div></section>
              {t.acceptanceCriteria ? <DetailSection title="Acceptance criteria"><MarkdownMessage text={t.acceptanceCriteria} allowImages={false} allowLocalFiles={false} /></DetailSection> : null}
              <DetailSection title="More actions"><div className="flex flex-wrap gap-2"><Button type="button" size="sm" variant="soft" disabled={busy || t.status === "READY"} onClick={() => setStatusM.mutate()}><RotateCcw className="mr-1.5 h-4 w-4" />{active ? "Queue next run" : "Move to To do"}</Button>{latest && stage !== "done" ? <Button type="button" size="sm" variant="ghost" disabled={!canRun} onClick={() => runNow.mutate(true)}>Run again</Button> : null}</div><p className="mt-2 text-xs text-foreground/60">Current chats keep running. Another attempt waits until the current run finishes.</p><p className="mt-3 text-xs text-foreground/60">Technical status: {friendly(t.status)} · Review: {friendly(t.reviewStatus)}</p></DetailSection>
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
  const [requiresReview, setRequiresReview] = useState(task.requiresHumanReview);
  const [requiresDeployment, setRequiresDeployment] = useState(task.requiresDeployment);
  const dirty = runner !== task.assignedRunner || model !== task.model || effort !== task.reasoningEffort || systemPrompt !== task.systemPrompt || requiresReview !== task.requiresHumanReview || requiresDeployment !== task.requiresDeployment;
  const save = useMutation({
    mutationFn: () => taskApi.updateTask(projectId, task.id, {
      title: task.title, description: task.description, spec: task.spec, acceptanceCriteria: task.acceptanceCriteria,
      systemPrompt, priority: task.priority, repositoryId: task.repositoryId, assignedRunner: runner, model, reasoningEffort: effort,
      executionEnvironment: task.executionEnvironment, scheduledStartAt: task.scheduledStartAt, deadlineAt: task.deadlineAt,
      maxExecutionMs: task.maxExecutionMs, maxAttempts: task.maxAttempts, requiresHumanReview: requiresReview,
      requiresDeployment, dependencies: task.dependencies,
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
      <label className="mt-3 block space-y-1 text-sm"><span>Extra instructions</span><textarea value={systemPrompt} onChange={e => setSystemPrompt(e.target.value)} rows={2} className="w-full rounded-md border border-card-border bg-control px-3 py-2 text-sm" /></label>
      <p className="mt-1 text-xs text-foreground/60">Sent first, followed by your task instructions and automatic progress guidance. Changes apply to the next attempt.</p>
      <div className="mt-3 space-y-2 text-sm"><label className="flex items-center gap-2"><input type="checkbox" checked={requiresReview} onChange={e => setRequiresReview(e.target.checked)} />Require my review before completion</label><label className="flex items-center gap-2"><input type="checkbox" checked={requiresDeployment} onChange={e => setRequiresDeployment(e.target.checked)} />Deployment is part of this task</label></div>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>Save</Button>
        {save.isError && <span className="text-xs text-danger-fg">{(save.error as Error).message}</span>}
      </div>
    </div>
  );
}
