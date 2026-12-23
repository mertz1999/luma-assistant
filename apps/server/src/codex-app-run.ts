import type { RunConfig, SkillListItem } from "@luma/shared";
import { NativeRpc, type WireMessage } from "./native-rpc.js";
import { nativeRequests, type NativeQuestion } from "./native-requests.js";

export function normalizeNativeItem(item: WireMessage): WireMessage | null {
  const status = item.status === "inProgress" ? "in_progress" : item.status;
  switch (item.type) {
    case "agentMessage": return { id: item.id, type: "agent_message", text: item.text };
    case "reasoning": return { id: item.id, type: "reasoning", text: [...(item.summary || []), ...(item.content || [])].join("\n") };
    case "plan": return { id: item.id, type: "plan", text: item.text };
    case "commandExecution": return { ...item, type: "command_execution", status, aggregated_output: item.aggregatedOutput || "", exit_code: item.exitCode };
    case "fileChange": return { ...item, type: "file_change", status };
    case "mcpToolCall": return { ...item, type: "mcp_tool_call", status };
    case "webSearch": return { ...item, type: "web_search", status };
    default: return null;
  }
}

export function codexInput(prompt: string, skills: SkillListItem[], images: string[]): WireMessage[] {
  const input: WireMessage[] = [{ type: "text", text: prompt, text_elements: [] }];
  for (const skill of skills) {
    if (skill.path.startsWith("app://")) input.push({ type: "mention", name: skill.name, path: skill.path });
    else if (!skill.path.startsWith("mcp://")) input.push({ type: "skill", name: skill.name, path: skill.path });
    else input[0].text += `\nUse the configured MCP server ${skill.name} for this request.`;
  }
  for (const image of images) input.push({ type: "localImage", path: image });
  return input;
}

export async function runCodexApp(rpc: NativeRpc, runId: string, config: RunConfig, prompt: string, selections: SkillListItem[], images: string[], emit: (value: WireMessage) => void, extraRoots: string[] = [], resumePath?: string): Promise<void> {
  const items = new Map<string, WireMessage>();
  let threadId: string | undefined;
  let turnId: string | undefined;
  let finished = false;
  let startupError: Error | undefined;
  const pending: WireMessage[] = [];
  let pendingBytes = 0;
  const notifications = new Set([
    "item/started", "item/completed", "item/agentMessage/delta",
    "item/commandExecution/outputDelta", "thread/tokenUsage/updated", "turn/completed", "error",
  ]);
  rpc.onMessage = m => {
    if (finished || startupError) return;
    const p = m.params || {};
    if (m.id !== undefined && m.method) {
      const reply = (result: unknown) => rpc.send({ id: m.id, result });
      const questions: NativeQuestion[] = Array.isArray(p.questions) ? p.questions.map((q: any) => ({ id: q.id, text: q.question || q.header, options: q.options?.map((o: any) => o.label), multi: q.multiSelect })) : [];
      const method = String(m.method);
      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
        nativeRequests.add(runId, "Permission requested", String(p.reason || p.command || "The runner needs your approval to continue."), [], accept => reply({ decision: accept ? "accept" : "decline" }));
      } else if (method === "item/tool/requestUserInput") {
        nativeRequests.add(runId, "Input requested", "", questions, (accept, answers) => reply({ answers: accept ? Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, { answers: values }])) : {} }));
      } else if (method === "item/permissions/requestApproval") {
        nativeRequests.add(runId, "Additional access requested", JSON.stringify(p.permissions || {}), [], accept => reply({ permissions: accept ? p.permissions : {}, scope: "turn" }));
      } else if (method === "mcpServer/elicitation/request") {
        const properties = p.request?.requestedSchema?.properties || p.requestedSchema?.properties || {};
        const fields = Object.entries(properties).map(([id, value]: [string, any]) => ({ id, text: value.title || value.description || id, options: value.enum?.map(String) }));
        nativeRequests.add(runId, "App needs information", String(p.message || p.request?.message || ""), fields, (accept, answers) => {
          const content = Object.fromEntries(Object.entries(answers).map(([id, values]) => {
            const type = properties[id]?.type; const value = values[0] || "";
            return [id, type === "boolean" ? value === "true" : type === "number" || type === "integer" ? Number(value) : value];
          }));
          reply({ action: accept ? "accept" : "decline", content: accept ? content : null, _meta: null });
        }, p.url || p.request?.url);
      } else rpc.send({ id: m.id, error: { code: -32601, message: "This request is not supported by Luma." } });
      return;
    }
    if (!notifications.has(m.method)) return;
    const eventTurnId = p.turnId ?? p.turn?.id;
    if (typeof p.threadId !== "string" || typeof eventTurnId !== "string") return;
    if (threadId && p.threadId !== threadId) return;
    // App-server also streams child-agent events. A reviewer's completion must
    // never finish this run or close the connection underneath its parent.
    if (!threadId || !turnId) {
      pendingBytes += Buffer.byteLength(JSON.stringify(m));
      if (pending.length >= 256 || pendingBytes > 2 * 1024 * 1024) {
        startupError = new Error("Codex sent too many events before confirming the active turn.");
        pending.length = 0;
        rpc.close();
      } else pending.push(m);
      return;
    }
    if (p.threadId !== threadId || eventTurnId !== turnId) return;
    if (m.method === "item/started" || m.method === "item/completed") {
      const item = normalizeNativeItem(p.item || {});
      if (item) { items.set(item.id, item); emit({ type: m.method === "item/started" ? "item.started" : "item.completed", item }); }
    } else if (m.method === "item/agentMessage/delta" || m.method === "item/commandExecution/outputDelta") {
      const item = items.get(p.itemId); if (!item) return;
      if (m.method === "item/agentMessage/delta") item.text = (item.text || "") + p.delta;
      else item.aggregated_output = (item.aggregated_output || "") + p.delta;
      emit({ type: "item.started", item });
    } else if (m.method === "thread/tokenUsage/updated") {
      const usage = p.tokenUsage?.last || p.tokenUsage?.total;
      if (usage) emit({ type: "turn.usage", usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cached_input_tokens: usage.cachedInputTokens } });
    } else if (m.method === "turn/completed") {
      const turn = p.turn || {};
      finished = true;
      emit(turn.status === "completed" ? { type: "turn.completed" } : turn.status === "interrupted" ? { type: "turn.interrupted" } : { type: "turn.failed", error: turn.error || { message: "Codex turn failed." } });
      nativeRequests.removeRun(runId); rpc.close();
    } else if (m.method === "error" && !p.willRetry) emit({ type: "error", message: p.error?.message || "Codex reported an error." });
  };
  await rpc.initialize();
  if (extraRoots.length) await rpc.request("skills/extraRoots/set", { extraRoots });
  const params = { cwd: config.workspace, model: config.model, approvalPolicy: config.approvalPolicy, sandbox: process.env.LUMA_DESKTOP === "1" ? "danger-full-access" : config.sandbox,
    config: { model_reasoning_effort: config.reasoningEffort } };
  const response = await rpc.request(config.sessionId ? "thread/resume" : "thread/start", { ...params, ...(config.sessionId ? { threadId: config.sessionId, excludeTurns: true, ...(resumePath ? { path: resumePath } : {}) } : {}) }, 60_000);
  threadId = response.thread?.id;
  if (!threadId) throw new Error("Codex did not confirm the active thread.");
  emit({ type: "thread.started", thread_id: threadId });
  const started = await rpc.request("turn/start", { threadId, model: config.model, effort: config.reasoningEffort, input: codexInput(prompt, selections, images) }, 60_000);
  if (startupError) throw startupError;
  turnId = started.turn?.id;
  if (!turnId) throw new Error("Codex did not confirm the active turn.");
  // Fast turns can emit notifications before the turn/start response arrives.
  const early = pending.splice(0);
  pendingBytes = 0;
  for (const message of early) rpc.onMessage(message);
}
