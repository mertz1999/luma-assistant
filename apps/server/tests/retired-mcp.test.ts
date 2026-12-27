import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { removeRetiredTaskServer } from "../src/retired-mcp.js";
import { ProjectStore } from "../src/project-store.js";

test("retirement removes only Luma's generated entry and preserves other MCP servers", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-retire-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "mcp.json");
  const memory = { url: "${env:LUMA_MEMORY_URL}" };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { "luma-memory": memory, custom: { command: "fixture" }, "luma-tasks": { url: "${env:LUMA_TASKS_URL}", headers: { Authorization: "Bearer ${env:LUMA_TASKS_TOKEN}" } } } }));
  assert.equal(removeRetiredTaskServer(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mcpServers: { "luma-memory": memory, custom: { command: "fixture" } } });
  assert.equal(removeRetiredTaskServer(file), false);
  const custom = JSON.stringify({ mcpServers: { "luma-tasks": { url: "https://custom.invalid/mcp" } } });
  fs.writeFileSync(file, custom);
  assert.equal(removeRetiredTaskServer(file), false);
  assert.equal(fs.readFileSync(file, "utf8"), custom);
  fs.writeFileSync(file, "invalid");
  assert.throws(() => removeRetiredTaskServer(file));
  assert.equal(fs.readFileSync(file, "utf8"), "invalid");
});

test("fresh project databases do not create the removed task feature", () => {
  const store = new ProjectStore(":memory:");
  try {
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    assert(!tables.some(table => /^(tasks|task_|backlog_|notifications|sync_|technical_logs|deployments|approvals)/.test(table.name)));
    const project = store.createProject({ name: "Preserved", instructions: "Keep project memory", allowAgentMemory: true });
    assert.equal(store.getProject(project.id).instructions, "Keep project memory");
  } finally { store.close(); }
});

test("existing project and historical data remain readable after upgrade", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-retired-data-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "projects.sqlite");
  let store = new ProjectStore(file);
  const project = store.createProject({ name: "Existing project", instructions: "Preserve these", allowAgentMemory: true });
  store.db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, archived_history TEXT); INSERT INTO tasks VALUES ('legacy', 'saved history');");
  store.close();
  store = new ProjectStore(file);
  try {
    assert.equal(store.getProject(project.id).instructions, "Preserve these");
    assert.deepEqual(store.db.prepare("SELECT * FROM tasks").get(), { id: "legacy", archived_history: "saved history" });
  } finally { store.close(); }
});
