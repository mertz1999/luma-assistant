import fs from "node:fs";
import path from "node:path";

const MiB = 1024 * 1024;
export type CapacitySettings = { maxConcurrentRuns: number; reserveMemoryMb: number; memoryPerRunMb: number };
export type MemorySample = { limit: number; used: number; reclaimable: number; hostAvailable: number };

/** Container working memory, excluding only readily reclaimable file/slab caches. */
export function readContainerMemory(): MemorySample | null {
  try {
    const group = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3);
    const roots = ["/sys/fs/cgroup", ...(group ? [path.join("/sys/fs/cgroup", group)] : [])];
    for (const root of roots) {
      if (!fs.existsSync(path.join(root, "memory.max"))) continue;
      const limit = Number(fs.readFileSync(path.join(root, "memory.max"), "utf8").trim());
      if (!Number.isFinite(limit) || limit <= 0) continue;
      const used = Number(fs.readFileSync(path.join(root, "memory.current"), "utf8"));
      const stats = Object.fromEntries(fs.readFileSync(path.join(root, "memory.stat"), "utf8").trim().split("\n").map(line => {
        const [key, value] = line.split(/\s+/); return [key, Number(value)];
      }));
      const host = fs.readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB/m);
      if (!Number.isFinite(used) || !host) return null;
      return { limit, used, reclaimable: Math.min(used, (stats.inactive_file || 0) + (stats.slab_reclaimable || 0)), hostAvailable: Number(host[1]) * 1024 };
    }
  } catch { /* Configured cloud admission fails closed if metrics are unavailable. */ }
  return null;
}

function validate(value: unknown): CapacitySettings {
  const v = value as CapacitySettings;
  if (!v || !Number.isInteger(v.maxConcurrentRuns) || v.maxConcurrentRuns < 1 || v.maxConcurrentRuns > 16
    || !Number.isInteger(v.reserveMemoryMb) || v.reserveMemoryMb < 0 || v.reserveMemoryMb > 8192
    || !Number.isInteger(v.memoryPerRunMb) || v.memoryPerRunMb < 128 || v.memoryPerRunMb > 4096) {
    throw new Error("Require maxConcurrentRuns (1–16), reserveMemoryMb (0–8192), memoryPerRunMb (128–4096).");
  }
  return { maxConcurrentRuns: v.maxConcurrentRuns, reserveMemoryMb: v.reserveMemoryMb, memoryPerRunMb: v.memoryPerRunMb };
}

export class RunCapacity {
  private settings: CapacitySettings;
  private lastRead = -Infinity;
  private reservations: number[] = [];

  constructor(private readonly settingsPath: string, defaults: CapacitySettings,
    private readonly sample = readContainerMemory, private readonly now = Date.now,
    private readonly minimumReserveMemoryMb = 0) {
    this.settings = this.validateSettings(defaults);
  }

  private validateSettings(value: unknown): CapacitySettings {
    const settings = validate(value);
    if (settings.reserveMemoryMb < this.minimumReserveMemoryMb) throw new Error(`Memory reserve must be at least ${this.minimumReserveMemoryMb} MiB on this deployment.`);
    return settings;
  }

  getSettings(): CapacitySettings {
    if (this.now() - this.lastRead >= 1000) {
      this.lastRead = this.now();
      try { this.settings = this.validateSettings(JSON.parse(fs.readFileSync(this.settingsPath, "utf8"))); }
      catch { /* Missing/invalid updates retain the last valid policy. */ }
    }
    return { ...this.settings };
  }

  update(value: unknown): CapacitySettings {
    const next = this.validateSettings(value);
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    const temp = `${this.settingsPath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.settingsPath);
    this.settings = next;
    this.lastRead = this.now();
    return { ...next };
  }

  /** Reserve startup memory before OS counters catch up with a newly spawned runner. */
  reserveStart(): void { this.reservations.push(this.now()); }

  status(activeRuns: number) {
    const settings = this.getSettings();
    this.reservations = this.reservations.filter(at => this.now() - at < 30_000);
    const reserved = this.reservations.length * settings.memoryPerRunMb * MiB;
    const memory = settings.reserveMemoryMb > 0 ? this.sample() : null;
    const available = memory ? Math.max(0, memory.limit - memory.used + memory.reclaimable - reserved) : null;
    let draining = false;
    try {
      const lease = JSON.parse(fs.readFileSync(path.join(path.dirname(this.settingsPath), "deployment-drain.json"), "utf8"));
      draining = Number.isFinite(lease.expiresAt) && lease.expiresAt > this.now();
    } catch { /* No deployment lease. */ }
    let reason: "deployment" | "slots" | "memory" | "host-memory" | "metrics-unavailable" | null = null;
    if (draining) reason = "deployment";
    else if (activeRuns >= settings.maxConcurrentRuns) reason = "slots";
    else if (settings.reserveMemoryMb > 0) {
      if (!memory) reason = "metrics-unavailable";
      else if (available! < (settings.reserveMemoryMb + settings.memoryPerRunMb) * MiB) reason = "memory";
      else if (memory.hostAvailable - reserved < (settings.reserveMemoryMb + settings.memoryPerRunMb) * MiB) reason = "host-memory";
    }
    return { ...settings, activeRuns, canStart: reason === null, reason,
      availableMemoryMb: available === null ? null : Math.floor(available / MiB),
      startupReservations: this.reservations.length };
  }
}
