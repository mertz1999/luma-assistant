import type { ExtensionCatalog, RunRunner } from "@luma/shared";
import { request } from "./api";

export function getExtensions(runner: RunRunner, workspace: string, refresh = false, available = false): Promise<ExtensionCatalog> {
  return request(`/api/extensions?${new URLSearchParams({ runner, ...(workspace ? { workspace } : {}), refresh: refresh ? "1" : "0", available: available ? "1" : "0" })}`);
}
export function extensionAction(runner: RunRunner, workspace: string, action: string, id: string): Promise<{ url?: string }> {
  return request("/api/extensions/action", { method: "POST", body: JSON.stringify({ runner, workspace, action, id }) });
}
export type ExtensionToken = { start: number; end: number; query: string };
export function findExtensionToken(value: string, runner: RunRunner): ExtensionToken | null {
  for (let index = value.length - 1; index >= 0; index--) {
    const char = value[index];
    if (char !== "$" && char !== "@" && !(char === "/" && runner === "claude")) continue;
    if (char === "@" && (value[index - 1] === "@" || value[index + 1] === "@")) continue;
    if (index > 0 && !/\s/.test(value[index - 1])) continue;
    const query = value.slice(index + 1);
    if (!/^[\w:.-]*$/.test(query)) return null;
    return { start: index, end: value.length, query };
  }
  return null;
}
