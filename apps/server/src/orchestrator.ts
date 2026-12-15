import type { ExecutionConfig, Task, TaskExecution, TaskSpecSnapshot, TaskPriority, TaskStatus } from "@luma/shared";
import type { ProjectStore } from "./project-store.js";
import type { TaskStore, TaskActor } from "./task-store.js";
import type { OrchestratorStore } from "./orchestrator-store.js";

// The orchestrator never spawns runners itself — it asks this adapter, which in production
// wraps RunManager.startRun. Tests inject a simulated runner for deterministic coverage.
export type OrchestratorRunner = {
  hasCapacity(): boolean;
  startRun(input: { execution: TaskExecution; task: Task; snapshot: TaskSpecSnapshot }): { runId: string; sessionId: string | null };
  stopRun?(runId: string): void;
};

export type RunOutcome = "completed" | "failed" | "stopped";
const SYSTEM: TaskActor = { kind: "user" };
const PRIORITY_ORDER: Record<TaskPriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
const TERMINAL = new Set(["COMPLETED", "DEPLOYED", "CANCELLED", "ROLLED_BACK"]);

export class TaskOrchestrator {
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private ticking = false;

  constructor(private readonly deps: {
    projects: ProjectStore; tasks: TaskStore; store: OrchestratorStore; runner: OrchestratorRunner;
    deviceId: string; defaultEnvironment: "desktop" | "cloud"; now?: () => number; log?: (m: string) => void;
  }) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  getConfig(): ExecutionConfig { return this.deps.store.getConfig(); }
  setConfig(input: unknown): ExecutionConfig { const c = this.deps.store.setConfig(input); this.tick(); return c; }
  enable(): ExecutionConfig { return this.setConfig({ enabled: true, emergencyStopped: false }); }
  disable(): ExecutionConfig { return this.deps.store.setConfig({ enabled: false }); }
  pause(): ExecutionConfig { return this.deps.store.setConfig({ paused: true }); }
  resume(): ExecutionConfig { return this.setConfig({ paused: false }); }
  // Emergency stop halts new work and stops every running execution immediately.
  emergencyStop(): ExecutionConfig {
    const config = this.deps.store.setConfig({ emergencyStopped: true });
    for (const exec of this.deps.store.activeExecutions()) {
      if (exec.runId && this.deps.runner.stopRun) try { this.deps.runner.stopRun(exec.runId); } catch { /* best effort */ }
      this.deps.store.finish(exec.id, "stopped", { error: "Emergency stop." });
      this.safeStatus(exec, "FAILED", "Emergency stop.");
    }
    return config;
  }
  clearEmergencyStop(): ExecutionConfig { return this.setConfig({ emergencyStopped: false }); }

  private localParts(now: number, timezone: string): { day: number; minutes: number } {
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(now));
      const weekday = parts.find(p => p.type === "weekday")?.value ?? "Sun";
      const hour = Number(parts.find(p => p.type === "hour")?.value ?? "0") % 24;
      const minute = Number(parts.find(p => p.type === "minute")?.value ?? "0");
      const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekday);
      return { day: day < 0 ? 0 : day, minutes: hour * 60 + minute };
    } catch { return { day: 0, minutes: 0 }; }
  }

  withinWindow(config: ExecutionConfig, now = this.now()): boolean {
    if (!config.schedule.enabled) return true;
    const { day, minutes } = this.localParts(now, config.schedule.timezone);
    if (!config.schedule.days.includes(day)) return false;
    const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
    const start = toMin(config.schedule.start), end = toMin(config.schedule.end);
    return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  }

  private dependenciesMet(task: Task): boolean {
    for (const depId of task.dependencies) {
      try { const dep = this.deps.tasks.getTask(task.projectId, depId); if (dep.status !== "COMPLETED" && dep.status !== "DEPLOYED") return false; }
      catch { return false; }
    }
    return true;
  }

  eligibleTasks(now = this.now()): Task[] {
    const out: Task[] = [];
    for (const project of this.deps.projects.listProjects()) {
      for (const task of this.deps.tasks.listTasks(project.id, { limit: 500 })) {
        if (task.status !== "READY" && task.status !== "QUEUED") continue;
        if (task.scheduledStartAt && task.scheduledStartAt > now) continue;
        if (this.deps.store.hasActiveExecution(task.id)) continue;
        if (!this.dependenciesMet(task)) continue;
        out.push(task);
      }
    }
    return out.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || a.orderKey - b.orderKey || a.createdAt - b.createdAt);
  }

  private runnerFor(task: Task, config: ExecutionConfig, perRunner: Record<string, number>): TaskExecution["runner"] | null {
    const capacity = (r: TaskExecution["runner"]) => config.workers[r] > 0 && (perRunner[r] ?? 0) < config.workers[r];
    if (task.assignedRunner !== "auto") return capacity(task.assignedRunner) ? task.assignedRunner : null;
    const order = [config.defaultRunner, "claude", "codex", "cursor"].filter((r, i, a) => a.indexOf(r) === i) as TaskExecution["runner"][];
    return order.find(capacity) ?? null;
  }

  private environmentFor(task: Task): "desktop" | "cloud" {
    return task.executionEnvironment === "auto" ? this.deps.defaultEnvironment : task.executionEnvironment;
  }

  private nextAttempt(taskId: string): number { return this.deps.store.listExecutions({ taskId, limit: 500 }).length + 1; }

  private safeStatus(exec: { projectId: string; taskId: string }, status: TaskStatus, note: string): void {
    try { this.deps.tasks.updateStatus(exec.projectId, exec.taskId, { status, note }, SYSTEM); } catch { /* transition may be illegal from a terminal state; ignore */ }
  }

  // The single scheduling pass. Reentrancy-guarded so overlapping triggers don't double-claim.
  tick(): number {
    if (this.ticking) return 0;
    this.ticking = true;
    try { return this.schedule(); } finally { this.ticking = false; }
  }

  private schedule(): number {
    const config = this.getConfig();
    if (!config.enabled || config.paused || config.emergencyStopped) return 0;
    if (!this.withinWindow(config)) return 0;
    const running = this.deps.store.activeExecutions().filter(e => e.status === "running");
    const perProject: Record<string, number> = {}, perRunner: Record<string, number> = {}, perEnv: Record<string, number> = {};
    for (const e of running) { perProject[e.projectId] = (perProject[e.projectId] ?? 0) + 1; perRunner[e.runner] = (perRunner[e.runner] ?? 0) + 1; perEnv[e.environment] = (perEnv[e.environment] ?? 0) + 1; }
    let available = config.maxConcurrentTasks - config.reservedManualSlots - running.length;
    let started = 0;
    if (available <= 0) return 0;
    for (const task of this.eligibleTasks()) {
      if (available <= 0) break;
      if (!this.deps.runner.hasCapacity()) break;
      if ((perProject[task.projectId] ?? 0) >= config.maxConcurrentPerProject) continue;
      const runner = this.runnerFor(task, config, perRunner);
      if (!runner) continue;
      const environment = this.environmentFor(task);
      if ((perEnv[environment] ?? 0) >= config.environmentLimits[environment]) continue;
      if (this.claimAndStart(task, config, runner, environment)) {
        started++; available--;
        perProject[task.projectId] = (perProject[task.projectId] ?? 0) + 1;
        perRunner[runner] = (perRunner[runner] ?? 0) + 1;
        perEnv[environment] = (perEnv[environment] ?? 0) + 1;
      }
    }
    if (started) this.log(`orchestrator started ${started} task(s)`);
    return started;
  }

  private claimAndStart(task: Task, config: ExecutionConfig, runner: TaskExecution["runner"], environment: "desktop" | "cloud", manual = false): TaskExecution | null {
    const exec = this.deps.store.claim({
      taskId: task.id, projectId: task.projectId, attempt: this.nextAttempt(task.id), runner,
      model: task.model || "", reasoningEffort: task.reasoningEffort || "", environment,
      snapshotId: null, branch: task.gitBranch, worktreePath: null, leaseOwner: this.deps.deviceId, leaseMs: config.executionTimeoutMs,
    });
    if (!exec) return null;
    try {
      const snapshot = this.deps.tasks.snapshotSpecification(task.projectId, task.id);
      this.deps.store.update(exec.id, { snapshot_id: snapshot.id });
      const fresh = this.deps.tasks.getTask(task.projectId, task.id);
      if (fresh.status === "READY") this.deps.tasks.updateStatus(task.projectId, task.id, { status: "QUEUED", note: "Queued by orchestrator." }, SYSTEM);
      this.deps.tasks.updateStatus(task.projectId, task.id, { status: "IN_PROGRESS", note: `${manual ? "Manual" : "Autonomous"} execution ${exec.id} (attempt ${exec.attempt}) started.` }, SYSTEM);
      const started = this.deps.runner.startRun({ execution: this.deps.store.getExecution(exec.id), task: fresh, snapshot });
      return this.deps.store.update(exec.id, { run_id: started.runId, session_id: started.sessionId ?? null, started_at: this.now() });
    } catch (error) {
      this.deps.store.finish(exec.id, "failed", { error: error instanceof Error ? error.message : "Failed to start execution." });
      this.safeStatus(exec, "FAILED", "Execution failed to start; requeued.");
      this.safeStatus(exec, "QUEUED", "Requeued after start failure.");
      this.log(`orchestrator failed to start task ${task.id}: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  // Manual override: start a specific task now, bypassing enabled/paused/schedule but still
  // honouring the lease (no duplicate execution) and emergency stop.
  runTaskNow(projectId: string, taskId: string, options: { restart?: boolean } = {}): TaskExecution {
    const config = this.getConfig();
    if (config.emergencyStopped) throw new Error("Autonomous execution is under emergency stop. Clear it first.");
    let task = this.deps.tasks.getTask(projectId, taskId);
    if (this.deps.store.hasActiveExecution(taskId)) throw new Error("This task already has an active execution.");
    if (options.restart || task.archivedAt !== null || ["BACKLOG", "DEPLOYED", "CANCELLED"].includes(task.status)) {
      task = this.deps.tasks.updateStatus(projectId, taskId, { status: "READY", note: "Started a new attempt from the task board." }, SYSTEM);
    }
    const runner = task.assignedRunner === "auto" ? config.defaultRunner : task.assignedRunner;
    const exec = this.claimAndStart(task, config, runner, this.environmentFor(task), true);
    if (!exec) throw new Error("Could not start the task; it may already be running.");
    return exec;
  }

  heartbeat(runId: string): void {
    const exec = this.deps.store.getExecutionByRunId(runId);
    if (exec && exec.status === "running") this.deps.store.heartbeat(exec.id, this.getConfig().executionTimeoutMs);
  }

  // Called from the RunManager run.lifecycle hook. Records the process-level outcome and handles
  // retry. The AI owns the task's final status via the MCP; a successful run is not a completion.
  onRunOutcome(runId: string, outcome: RunOutcome, error?: string): void {
    const exec = this.deps.store.getExecutionByRunId(runId);
    if (!exec || exec.status !== "running") return;
    if (outcome === "completed") {
      this.deps.store.finish(exec.id, "succeeded", { resultSummary: "Run completed." });
      // A worker exit never proves task completion. Surface an unfinished handoff instead of
      // leaving an idle task in Working forever. A human's queued next attempt stays intact.
      const task = this.deps.tasks.getTask(exec.projectId, exec.taskId);
      if (["IN_PROGRESS", "TESTING", "AI_REVIEW"].includes(task.status)) {
        this.deps.tasks.requestReview(exec.projectId, exec.taskId, { kind: "implementation", note: "The session finished without a final task outcome. Review the result or continue the task; completion has not been assumed." }, SYSTEM);
      } else if (task.status === "DEPLOYING") {
        this.safeStatus(exec, "FAILED", "The session ended before deployment was confirmed. Check the deployment and session before retrying.");
      }
    } else {
      this.deps.store.finish(exec.id, outcome === "stopped" ? "stopped" : "failed", { error: error ?? outcome });
      this.maybeRetry(exec);
    }
    this.tick();
  }

  private maybeRetry(exec: TaskExecution): void {
    let task: Task;
    try { task = this.deps.tasks.getTask(exec.projectId, exec.taskId); } catch { return; }
    // A human has already requested a fresh run. An older failure must not
    // replace that READY state; the active lease still gates the next start.
    if (task.status === "READY" || TERMINAL.has(task.status)) return;
    this.safeStatus(exec, "FAILED", `Execution attempt ${exec.attempt} failed.`);
    if (exec.attempt < task.maxAttempts) this.safeStatus(exec, "QUEUED", `Requeued for retry (attempt ${exec.attempt + 1} of ${task.maxAttempts}).`);
  }

  // Startup recovery: any execution still marked running after a restart has a dead process.
  // Mark it orphaned and requeue cautiously (attempts permitting). We never silently reassign a
  // task whose lease has not actually expired.
  recover(): void {
    for (const exec of this.deps.store.staleExecutions(this.now())) {
      this.deps.store.finish(exec.id, "orphaned", { error: "Interrupted by restart or expired lease." });
      this.maybeRetry(exec);
    }
  }

  activeExecutions(): TaskExecution[] { return this.deps.store.activeExecutions(); }
}
