import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore } from "../src/project-store.js";
import { SyncStore, SyncEngine } from "../src/sync-store.js";

// Two independent databases standing in for a Desktop and a Cloud instance.
function device(id: string) {
  const projects = new ProjectStore(":memory:");
  const sync = new SyncStore(projects.db);
  sync.registerDevice({ id, name: id, kind: id === "cloud" ? "cloud" : "desktop" });
  const engine = new SyncEngine(sync);
  return { id, projects, sync, engine, peer(other: { id: string; sync: SyncStore }) { return { deviceId: other.id, eventsSince: (seq: number, limit?: number) => other.sync.eventsSince(seq, limit) }; }, close: () => projects.close() };
}

test("changes propagate incrementally and idempotently between devices", () => {
  const a = device("desktop"), b = device("cloud");
  try {
    a.sync.recordChange("task", "t1", "p1", 1, { title: "Build" }, a.id);
    const r1 = b.engine.pullFrom(b.peer(a));
    assert.equal(r1.applied, 1);
    assert.equal(JSON.parse(b.sync.getRecord("task", "t1")!.payload!).title, "Build");
    // Re-pull with no new events is a no-op.
    assert.equal(b.engine.pullFrom(b.peer(a)).applied, 0);
    // Incremental update.
    a.sync.recordChange("task", "t1", "p1", 2, { title: "Build v2" }, a.id);
    assert.equal(b.engine.pullFrom(b.peer(a)).applied, 1);
    assert.equal(JSON.parse(b.sync.getRecord("task", "t1")!.payload!).title, "Build v2");
    assert.equal(b.sync.getRecord("task", "t1")!.revision, 2);
  } finally { a.close(); b.close(); }
});

test("deletions sync and stale remote events are ignored", () => {
  const a = device("desktop"), b = device("cloud");
  try {
    a.sync.recordChange("backlog_item", "x", "p1", 1, { title: "idea" }, a.id);
    b.engine.pullFrom(b.peer(a));
    a.sync.recordChange("backlog_item", "x", "p1", 2, null, a.id, { deleted: true });
    b.engine.pullFrom(b.peer(a));
    assert.equal(b.sync.getRecord("backlog_item", "x")!.deleted, 1);
    // B already advanced to a newer revision; an older remote event does not regress it.
    b.sync.recordChange("backlog_item", "y", "p1", 5, { title: "newer" }, b.id);
    a.sync.recordChange("backlog_item", "y", "p1", 3, { title: "older" }, a.id);
    const out = b.sync.applyRemote({ entityType: "backlog_item", entityId: "y", projectId: "p1", op: "upsert", revision: 3, contentHash: "zzz", payload: JSON.stringify({ title: "older" }) });
    assert.equal(out, "stale_remote");
    assert.equal(JSON.parse(b.sync.getRecord("backlog_item", "y")!.payload!).title, "newer");
  } finally { a.close(); b.close(); }
});

test("concurrent same-revision edits raise a preserved conflict, resolvable without data loss", () => {
  const a = device("desktop"), b = device("cloud");
  try {
    // Both edit the same task to revision 2 with different content, independently.
    a.sync.recordChange("task", "t9", "p1", 2, { spec: "A's spec" }, a.id);
    b.sync.recordChange("task", "t9", "p1", 2, { spec: "B's spec" }, b.id);
    const result = b.engine.pullFrom(b.peer(a));
    assert.equal(result.conflicts, 1);
    // B's working copy is NOT overwritten; both versions are preserved for resolution.
    assert.equal(JSON.parse(b.sync.getRecord("task", "t9")!.payload!).spec, "B's spec");
    const conflicts = b.sync.listConflicts("open");
    assert.equal(conflicts.length, 1);
    assert.equal(JSON.parse(conflicts[0].localPayload!).spec, "B's spec");
    assert.equal(JSON.parse(conflicts[0].remotePayload!).spec, "A's spec");
    // Resolve in favour of remote -> becomes a new, higher revision that will propagate.
    b.sync.resolveConflict(conflicts[0].id, "remote", b.id);
    assert.equal(JSON.parse(b.sync.getRecord("task", "t9")!.payload!).spec, "A's spec");
    assert.equal(b.sync.getRecord("task", "t9")!.revision, 3);
    assert.equal(b.sync.listConflicts("open").length, 0);
  } finally { a.close(); b.close(); }
});

test("offline edits all sync in order after reconnect; device registry tracks peers", () => {
  const a = device("desktop"), b = device("cloud");
  try {
    // B is 'offline' while A makes several changes.
    for (let i = 1; i <= 5; i++) a.sync.recordChange("decision", `d${i}`, "p1", 1, { title: `D${i}` }, a.id);
    const result = b.engine.pullFrom(b.peer(a)); // reconnect
    assert.equal(result.applied, 5);
    for (let i = 1; i <= 5; i++) assert.ok(b.sync.getRecord("decision", `d${i}`));
    assert.equal(b.sync.getCursor(a.id), a.sync.latestSeq(), "cursor caught up");
    b.sync.registerDevice({ id: a.id, name: "Desktop", kind: "desktop" });
    assert.ok(b.sync.listDevices().some(d => d.id === a.id));
  } finally { a.close(); b.close(); }
});
