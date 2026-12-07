import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { redactSecrets } from "../src/redact.js";
import { ProjectStore } from "../src/project-store.js";
import { KnowledgeStore } from "../src/knowledge-store.js";

test("redactSecrets masks common credential shapes", () => {
  assert.ok(!redactSecrets("key is sk-ABCDEF0123456789abcdef").includes("sk-ABCDEF"));
  assert.ok(!redactSecrets("ghp_0123456789ABCDEFGHIJ0123456789abcd").includes("ghp_0123"));
  assert.ok(!redactSecrets("token=supersecretvalue123").includes("supersecretvalue123"));
  assert.ok(redactSecrets("Authorization: Bearer abcdef123456789").includes("Bearer [REDACTED]"));
  assert.equal(redactSecrets("nothing sensitive here"), "nothing sensitive here");
});

test("technical logs are redacted before storage", () => {
  const projects = new ProjectStore(":memory:");
  const knowledge = new KnowledgeStore(projects.db);
  try {
    const project = projects.createProject({ name: "P", instructions: "", allowAgentMemory: true });
    knowledge.addTechnicalLog(project.id, { resource: "env", category: "security", reason: "set api_key=sk-SHOULDNOTPERSIST123456", newState: "token=anotherSecretValue99" }, { kind: "session", sessionId: "s", runId: "r" });
    const log = knowledge.searchTechnicalLogs(project.id)[0];
    assert.ok(!log.reason.includes("sk-SHOULDNOTPERSIST"), "secret removed from reason");
    assert.ok(!log.newState.includes("anotherSecretValue99"), "secret removed from new state");
  } finally { projects.close(); }
});

test("database backup produces a readable copy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-bk-"));
  const projects = new ProjectStore(path.join(dir, "projects.sqlite"));
  try {
    projects.createProject({ name: "Backup me", instructions: "", allowAgentMemory: true });
    const file = await projects.backup(path.join(dir, "backups"));
    assert.ok(fs.existsSync(file));
    const copy = new Database(file, { readonly: true });
    assert.equal((copy.prepare("SELECT COUNT(*) c FROM assistant_projects").get() as { c: number }).c, 1);
    copy.close();
  } finally { projects.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
