import type { Readable } from "node:stream";

type Message = Record<string, any>;
type Rpc = { child: { stdout: Readable }; onMessage: (message: Message) => void };
const wrapped = new WeakSet<object>();
const mergeable = new Set(["item/agentMessage/delta", "item/commandExecution/outputDelta"]);

/** Yield between notifications and merge adjacent text deltas losslessly. */
export function makeRpcFair(rpc: Rpc): void {
  if (wrapped.has(rpc) || Object.getOwnPropertyDescriptor(rpc, "__lumaRpcFair")?.value) return;
  wrapped.add(rpc);
  Object.defineProperty(rpc, "__lumaRpcFair", { value: true, configurable: true });
  const stream = rpc.child.stdout;
  let handler = rpc.onMessage;
  const queue: Message[] = [];
  let head = 0;
  let scheduled: NodeJS.Immediate | null = null;
  const resume = stream.resume.bind(stream);
  // Other consumers must not undo backpressure while notifications are queued.
  stream.resume = () => head < queue.length ? stream : resume();
  const drain = (all = false) => {
    if (scheduled) { clearImmediate(scheduled); scheduled = null; }
    const start = Date.now();
    try {
      while (head < queue.length && (all || Date.now() - start < 8)) handler(queue[head++]);
    } finally {
      if (head >= queue.length) { queue.length = 0; head = 0; if (!stream.destroyed) stream.resume(); }
      else scheduled = setImmediate(drain);
    }
  };
  const enqueue = (message: Message) => {
    stream.pause();
    const last = queue.length > head ? queue[queue.length - 1] : null;
    if (last && mergeable.has(message.method) && last.method === message.method
      && typeof message.params?.itemId === "string" && message.params.itemId === last.params?.itemId
      && message.params?.threadId === last.params?.threadId && message.params?.turnId === last.params?.turnId
      && typeof message.params?.delta === "string" && typeof last.params?.delta === "string"
      && last.params.delta.length + message.params.delta.length <= 65536) {
      last.params.delta += message.params.delta;
    } else queue.push(message);
    if (!scheduled) scheduled = setImmediate(drain);
  };
  Object.defineProperty(rpc, "onMessage", { configurable: true, get: () => enqueue, set: value => { handler = value; } });
  stream.prependOnceListener("end", () => drain(true));
  stream.prependOnceListener("close", () => drain(true));
}
