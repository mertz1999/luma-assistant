/** Keep the deadline active through body download, not just response headers. */
export async function withRequestDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: { signal?: AbortSignal | null; timeoutMs?: number } = {},
): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 20_000;
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    return await operation(controller.signal);
  } catch (error) {
    if (timedOut) throw new Error("Loading timed out. Your chat is safe. Please retry.");
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

/** A focus event, SSE reconnect, and polling must share one in-flight read. */
export class InFlightReads {
  private readonly reads = new Map<string, Promise<void>>();

  run(key: string, operation: () => Promise<void>): Promise<void> {
    const existing = this.reads.get(key);
    if (existing) return existing;
    const read = Promise.resolve().then(operation).finally(() => {
      if (this.reads.get(key) === read) this.reads.delete(key);
    });
    this.reads.set(key, read);
    return read;
  }
}
