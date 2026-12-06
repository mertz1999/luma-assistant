import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectError } from "./project-store.js";

// Injects the luma-tasks MCP into each runner the same way luma-memory is injected, so every
// project-scoped run on Claude, Codex and Cursor automatically receives the task tools.

export function codexTasksArgs(url: string): string[] {
  return ["-c", `mcp_servers.luma-tasks.url=${JSON.stringify(url)}`,
    "-c", 'mcp_servers.luma-tasks.bearer_token_env_var="LUMA_TASKS_TOKEN"',
    "-c", "mcp_servers.luma-tasks.enabled=true",
    "-c", "mcp_servers.luma-tasks.required=true"];
}

export function claudeTasksConfig(directory: string, runId: string, url: string, token: string): string {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${runId}.tasks.json`);
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { "luma-tasks": { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
  return file;
}

export function ensureCursorTasksConfig(): void {
  const file = path.join(process.env.CURSOR_CONFIG_DIR || path.join(os.homedir(), ".cursor"), "mcp.json");
  const desired = { url: "${env:LUMA_TASKS_URL}", headers: { Authorization: "Bearer ${env:LUMA_TASKS_TOKEN}" } };
  let config: Record<string, any> = { mcpServers: {} };
  if (fs.existsSync(file)) {
    try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { throw new ProjectError("Cursor's mcp.json is invalid; it was left unchanged.", 409); }
  }
  if (!config || typeof config !== "object" || Array.isArray(config) || (config.mcpServers && (typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)))) throw new ProjectError("Cursor's MCP configuration is invalid; it was left unchanged.", 409);
  config.mcpServers ||= {};
  const existing = config.mcpServers["luma-tasks"];
  if (existing) {
    if (existing.url !== desired.url || existing.headers?.Authorization !== desired.headers.Authorization) throw new ProjectError("Cursor already has a different luma-tasks server. Rename that entry before enabling Luma tasks.", 409);
    return;
  }
  config.mcpServers["luma-tasks"] = desired;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tasks.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}
