import { randomUUID } from "node:crypto";

export type NativeQuestion = { id: string; text: string; options?: string[]; multi?: boolean };
export type NativeRequest = { id: string; runId: string; title: string; detail: string; questions: NativeQuestion[]; url?: string; createdAt: number };

/** Requests belong to the running native process; they are never replayed after a restart. */
export class NativeRequests {
  private requests = new Map<string, { value: NativeRequest; answer: (accept: boolean, answers: Record<string, string[]>) => void }>();
  list(): NativeRequest[] { return [...this.requests.values()].map(r => r.value); }
  add(runId: string, title: string, detail: string, questions: NativeQuestion[], answer: (accept: boolean, answers: Record<string, string[]>) => void, url?: string): void {
    const id = randomUUID();
    this.requests.set(id, { value: { id, runId, title, detail, questions, url, createdAt: Date.now() }, answer });
  }
  answer(id: string, accept: boolean, answers: Record<string, string[]>): boolean {
    const pending = this.requests.get(id); if (!pending) return false;
    this.requests.delete(id); pending.answer(accept, answers); return true;
  }
  removeRun(runId: string): void {
    for (const [id, request] of this.requests) if (request.value.runId === runId) this.requests.delete(id);
  }
}

export const nativeRequests = new NativeRequests();
