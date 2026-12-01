import { nativeRequests } from "./native-requests.js";

/** Claude's SDK uses this stream control envelope for tool approvals and questions. */
export function handleClaudeControl(runId: string, message: Record<string, any>, send: (value: unknown) => void): void {
  const request = message.request || {};
  const respond = (response: unknown) => send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
  if (request.subtype !== "can_use_tool") {
    send({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "This control request is not supported by Luma." } }); return;
  }
  const input = request.input || {};
  const questions = request.tool_name === "AskUserQuestion" && Array.isArray(input.questions) ? input.questions.map((q: any) => ({ id: q.question, text: q.question, options: q.options?.map((o: any) => o.label), multi: q.multiSelect })) : [];
  nativeRequests.add(runId, questions.length ? "Claude needs your input" : "Claude requests permission", questions.length ? "" : `${request.tool_name || "Tool"}\n${JSON.stringify(input).slice(0, 4000)}`, questions, (accept, answers) => respond(accept ? { behavior: "allow", updatedInput: questions.length ? { ...input, answers: Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, values.join(", ")])) } : input } : { behavior: "deny", message: "The user declined this request." }));
}
