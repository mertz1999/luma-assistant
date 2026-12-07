import { z } from "zod";

export const syncDeviceKindSchema = z.enum(["desktop", "cloud"]);
export type SyncDeviceKind = z.infer<typeof syncDeviceKindSchema>;

// Entities that participate in Desktop<->Cloud sync. Machine-specific paths, credentials,
// runtime processes, worktrees and device settings are deliberately NOT synced.
export const syncEntityTypes = [
  "project", "repository", "task", "task_comment", "specification_revision", "backlog_item",
  "technical_log", "architecture_decision", "deployment", "approval", "memory", "execution_summary",
] as const;
export type SyncEntityType = (typeof syncEntityTypes)[number];
export const syncOpSchema = z.enum(["upsert", "delete"]);

export const syncDeviceSchema = z.object({
  id: z.string().min(1), name: z.string().min(1).max(200), kind: syncDeviceKindSchema,
});
export type SyncDevice = SyncDevice_;
type SyncDevice_ = { id: string; name: string; kind: SyncDeviceKind; lastSeenAt: number; createdAt: number };

export type SyncEvent = {
  seq: number; entityType: SyncEntityType; entityId: string; projectId: string | null;
  op: z.infer<typeof syncOpSchema>; revision: number; contentHash: string; payload: string | null;
  deviceId: string; createdAt: number;
};

export type SyncConflict = {
  id: string; entityType: SyncEntityType; entityId: string; projectId: string | null;
  localRevision: number; remoteRevision: number; localPayload: string | null; remotePayload: string | null;
  status: "open" | "resolved"; resolution: "local" | "remote" | null; createdAt: number; resolvedAt: number | null;
};

// Outcome of applying one remote event locally.
export type SyncApplyOutcome = "applied" | "noop" | "stale_remote" | "conflict";

export const syncPushSchema = z.object({
  deviceId: z.string().min(1),
  events: z.array(z.object({
    entityType: z.enum(syncEntityTypes), entityId: z.string().min(1), projectId: z.string().nullable(),
    op: syncOpSchema, revision: z.number().int().nonnegative(), contentHash: z.string(), payload: z.string().nullable(),
  })).max(1000),
});
export type SyncStatusLabel = "Synced" | "Syncing" | "Offline" | "Pending Changes" | "Conflict" | "Sync Failed";