import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionListItem } from "@luma/shared";
import { latestTaskSessions, sessionPage, projectSessionPages } from "../src/session-list.js";
import { MessageDatabase } from "../src/message-db.js";

const row = (id: string, projectId = "p1", extra: Partial<SessionListItem> = {}): SessionListItem => ({
  id, projectId, title: id, status: "completed", updatedAt: Number(id.replace(/\D/g, "")) || 1,
  runner: "codex", sourceTag: "in-app", sourceRaw: "in-app", workspace: "/tmp",
  latestRunId: id, lastMessagePreview: "", messageCount: 1, historyOnly: false, ...extra,
});

test("each project gets its own latest ten and independent continuation", () => {
  const items = Array.from({ length: 25 }, (_, i) => row(`a${i}`)).concat(Array.from({ length: 12 }, (_, i) => row(`b${i}`, "p2")));
  const initial = projectSessionPages(items);
  assert.equal(initial.items.filter(i => i.projectId === "p1").length, 10);
  assert.equal(initial.items.filter(i => i.projectId === "p2").length, 10);
  const first = initial.items.filter(i => i.projectId === "p1");
  assert.deepEqual(first.map(i => i.id), Array.from({ length: 10 }, (_, i) => `a${24 - i}`));
  const older = sessionPage(items.filter(i => i.projectId === "p1"), 10, initial.projectCursors.p1);
  assert.equal(older.items.length, 10);
  assert.ok(older.items.every(i => !first.some(f => f.id === i.id)));
  assert.equal(sessionPage(items.filter(i => i.projectId === "p2"), 10, initial.projectCursors.p2).items.length, 2);
});

test("retry collapse precedes pagination and latest attempt wins over later updates to an old attempt", () => {
  const retry = row("retry", "p1", { taskId: "t1", taskExecutionAt: 30, updatedAt: 30 });
  const rows = Array.from({ length: 24 }, (_, i) => row(`old${i}`, "p1", { taskId: "t1", taskExecutionAt: i, updatedAt: 200 + i }));
  const compact = latestTaskSessions([...rows, retry, row("manual"), row("other-task", "p1", { taskId: "t2" }), row("other-project", "p2", { taskId: "t1" })]);
  assert.equal(compact.length, 4);
  assert.equal(compact.filter(i => i.projectId === "p1" && i.taskId === "t1")[0].id, retry.id);
  assert.equal(projectSessionPages(compact).items.length, 4);
});

test("keyset pagination survives a new session, deletion and identical timestamps", () => {
  const rows = Array.from({ length: 23 }, (_, i) => row(String(i).padStart(2, "0"), "p1", { updatedAt: 10 }));
  const first = sessionPage(rows);
  const changed = [row("new", "p1", { updatedAt: 20 }), ...rows.filter(i => i.id !== "00")];
  const second = sessionPage(changed, 10, first.nextCursor);
  assert.deepEqual(second.items.map(i => i.id), rows.slice(10, 20).map(i => i.id));
  assert.equal(sessionPage(changed, 10, second.nextCursor).nextCursor, null);
  assert.throws(() => sessionPage(rows, 10, "bad-cursor"), /Invalid session cursor/);
});

test("custom names persist in SQLite independently of generated session summaries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-title-"));
  const file = path.join(dir, "messages.sqlite");
  let db = new MessageDatabase(file);
  try {
    db.setMeta("session_title:s1", "Design review");
    db.setMeta("other", "ignored");
    assert.equal(db.getSessionTitles().get("s1"), "Design review");
    db.close(); db = new MessageDatabase(file);
    assert.deepEqual([...db.getSessionTitles()], [["s1", "Design review"]]);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
