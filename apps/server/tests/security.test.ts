import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { redactSecrets } from "../src/redact.js";
import { ProjectStore } from "../src/project-store.js";

test("redactSecrets masks common credential shapes", () => {
  assert.ok(!redactSecrets("key is sk-ABCDEF0123456789abcdef").includes("sk-ABCDEF"));
  assert.ok(!redactSecrets("ghp_0123456789ABCDEFGHIJ0123456789abcd").includes("ghp_0123"));
  assert.ok(!redactSecrets("token=supersecretvalue123").includes("supersecretvalue123"));
  assert.ok(redactSecrets("Authorization: Bearer abcdef123456789").includes("Bearer [REDACTED]"));
  assert.equal(redactSecrets("nothing sensitive here"), "nothing sensitive here");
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
