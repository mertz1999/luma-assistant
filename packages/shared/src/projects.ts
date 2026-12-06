import { z } from "zod";

export const projectInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).default(""),
  instructions: z.string().max(12000).default(""),
  architecture: z.string().max(20000).default(""),
  infrastructure: z.string().max(20000).default(""),
  defaultBranch: z.string().trim().max(200).default("main"),
  allowAgentMemory: z.boolean().default(true),
});
export const projectUpdateSchema = projectInputSchema.extend({ expectedRevision: z.number().int().positive() });
export type Project = z.infer<typeof projectInputSchema> & { id: string; revision: number; createdAt: number; updatedAt: number; sessionCount: number; memoryCount: number; repositoryCount: number };

// A project may hold multiple repositories; each records its git URL plus the Desktop and
// Cloud checkout paths so autonomous workers know where to operate in each environment.
export const repositoryInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  gitUrl: z.string().trim().max(500).default(""),
  desktopPath: z.string().trim().max(1000).default(""),
  cloudPath: z.string().trim().max(1000).default(""),
  defaultBranch: z.string().trim().max(200).default("main"),
  isPrimary: z.boolean().default(false),
});
export const repositoryUpdateSchema = repositoryInputSchema.extend({ expectedRevision: z.number().int().positive() });
export const repositoryRemoveSchema = z.object({ expectedRevision: z.number().int().positive() });
export type Repository = z.infer<typeof repositoryInputSchema> & { id: string; projectId: string; revision: number; createdAt: number; updatedAt: number; deletedAt: number | null };

export const projectExportFormatSchema = z.enum(["markdown", "json", "both"]).default("both");
export const memoryCategorySchema = z.enum(["fact", "decision", "preference", "lesson"]);
export const memoryInputSchema = z.object({
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(8000),
  category: memoryCategorySchema.default("fact"),
  reason: z.string().trim().min(1).max(1000),
});
export const memoryUpdateSchema = memoryInputSchema.extend({ expectedRevision: z.number().int().positive() });
export const memoryRemoveSchema = z.object({ expectedRevision: z.number().int().positive(), reason: z.string().trim().min(1).max(1000) });
export const memoryUndoSchema = memoryRemoveSchema.extend({ restoreRevision: z.number().int().positive().optional() });
const memoryIdSchema = z.object({ id: z.string().min(1) });
export const memoryToolSchemas = {
  memory_search: z.object({ query: z.string().max(2000).default("") }).strict(),
  memory_get: memoryIdSchema.strict(),
  memory_history: memoryIdSchema.strict(),
  memory_add: memoryInputSchema.strict(),
  memory_update: memoryUpdateSchema.extend(memoryIdSchema.shape).strict(),
  memory_remove: memoryRemoveSchema.extend(memoryIdSchema.shape).strict(),
  memory_undo: memoryUndoSchema.extend(memoryIdSchema.shape).strict(),
};
export type MemoryInput = z.infer<typeof memoryInputSchema>;
export type MemoryItem = Omit<MemoryInput, "reason"> & { id: string; projectId: string; revision: number; createdAt: number; updatedAt: number; deletedAt: number | null };
export type MemoryActor = { kind: "user" | "session"; sessionId?: string; runId?: string };
export type MemoryRevision = { id: string; memoryId: string; projectId: string; revision: number; action: "add" | "update" | "remove" | "undo" | "restore"; reason: string; actor: MemoryActor; before: MemoryItem | null; after: MemoryItem; createdAt: number };
export type ProjectRunContext = { runId: string; projectId: string; sessionId: string; instructionsRevision: number; memories: Array<{ id: string; revision: number }>; createdAt: number };
