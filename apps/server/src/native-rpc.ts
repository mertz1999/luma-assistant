import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { makeRpcFair } from "./fair-rpc.js";

export type NativeCommand = { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };
export type WireMessage = Record<string, any>;

/** Bounded JSONL transport shared by native discovery and Codex turns. */
export class NativeRpc {
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private buffer = "";
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  onMessage: (message: WireMessage) => void = () => {};
  onStderr: (text: string) => void = () => {};
  constructor(command: NativeCommand) {
    this.child = spawn(command.executable, command.args, { cwd: command.cwd, env: command.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 16 * 1024 * 1024) { this.fail(new Error("Native CLI response exceeded the size limit.")); this.close(); return; }
      let end: number;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
        let message: WireMessage;
        try { message = JSON.parse(line); } catch { continue; }
        if (!message || typeof message !== "object") continue;
        const pending = typeof message.id === "number" && !message.method ? this.pending.get(message.id) : undefined;
        if (pending) {
          this.pending.delete(message.id); clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(String(message.error.message || "Native CLI rejected the request.")));
          else pending.resolve(message.result);
        } else this.onMessage(message);
      }
    });
    this.child.stderr.on("data", chunk => this.onStderr(String(chunk)));
    makeRpcFair(this);
    this.child.stdin.on("error", () => this.fail(new Error("Native CLI closed its input.")));
    this.child.on("error", () => this.fail(new Error("Cannot start the native CLI. Check its installation and permissions.")));
    this.child.on("close", () => this.fail(new Error("Native CLI exited before completing the request.")));
    this.child.once("exit", () => {
      // An MCP child can retain an inherited pipe after the CLI exits. Drain the
      // final JSON first, then release pipes so the run's close handler can finish.
      const drain = setTimeout(() => { this.child.stdout.destroy(); this.child.stderr.destroy(); }, 1000).unref();
      this.child.once("close", () => clearTimeout(drain));
    });
  }
  send(message: unknown): void {
    if (!this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  request(method: string, params: unknown = {}, timeout = 25_000): Promise<any> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out. Check the runner's login and connections.`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer }); this.send({ id, method, params });
    });
  }
  async initialize(): Promise<void> {
    await this.request("initialize", { clientInfo: { name: "luma_assistant", title: "Luma Assistant", version: "0.3.5" }, capabilities: { experimentalApi: true } });
    this.send({ method: "initialized", params: {} });
  }
  close(): void {
    this.fail(new Error("Native connection closed."));
    this.child.stdin.end(); this.child.kill("SIGTERM");
    const timer = setTimeout(() => { if (this.child.exitCode === null) this.child.kill("SIGKILL"); }, 1500).unref();
    this.child.once("close", () => clearTimeout(timer));
  }
  private fail(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }
}
