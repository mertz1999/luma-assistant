import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { MessageDatabase } from "../src/message-db.js";
import { readEventTail, boundedEvents, writeBoundedStream } from "../src/memory-bounds.js";

const event = (id: number, text = "hello") => ({ id: String(id), at: id, source: "stdout" as const, text });

test("large log tails stay bounded, preserve UTF-8 and tolerate partial rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-log-test-"));
  const file = path.join(dir, "events.jsonl");
  try {
    fs.writeFileSync(file, Array.from({ length: 10000 }, (_, i) => JSON.stringify(event(i, "سلام".repeat(30)))).join("\n") + '\n{"incomplete":');
    const size = fs.statSync(file).size;
    const rows = readEventTail(file, 4096, 5);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map(r => r.id), ["9995", "9996", "9997", "9998", "9999"]);
    assert.equal(rows[0].text, "سلام".repeat(30));
    assert.equal(fs.statSync(file).size, size, "full history is untouched");
    fs.writeFileSync(file, JSON.stringify(event(1, "x".repeat(10000))));
    assert.deepEqual(readEventTail(file, 1024), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("active event buffers enforce byte and count bounds, including oversized output", () => {
  assert.equal(boundedEvents([event(1), event(2), event(3)], 2).length, 2);
  assert.deepEqual(boundedEvents([event(1, "x".repeat(2000)), event(2)], 10, 256).map(e => e.id), ["2"]);
  assert.deepEqual(boundedEvents([event(1, "x".repeat(2000))], 10, 256), []);
});

test("slow streaming clients are disconnected before output queues exceed the budget", () => {
  let writes = 0;
  const client = { writableLength: 500, destroyed: false, write: () => writes++, destroy() { this.destroyed = true; } };
  assert.equal(writeBoundedStream(client, "ok", 1024), true);
  assert.equal(writeBoundedStream(client, "x".repeat(600), 1024), false);
  assert.equal(writes, 1);
  assert.equal(client.destroyed, true);
});

// Exercise the actual store/outbox classes without starting the production server
// or invoking a model. Persistence is a real SQLite database; only UI helpers and
// server globals are supplied by this isolated harness.
const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
function loadClass(name: string, end: string, globals: Record<string, unknown>): any {
  const start = source.indexOf(`class ${name} `);
  const body = source.slice(start, source.indexOf(end, start));
  const js = ts.transpile(body, { target: ts.ScriptTarget.ES2022 });
  return new Function(...Object.keys(globals), `${js}; return ${name};`)(...Object.values(globals));
}

test("sending, delivery updates and streamed upserts never hydrate a large conversation", () => {
  const db = new MessageDatabase(":memory:");
  let store: any;
  try {
    const row = (id: string, sequence: number, text: string) => ({ id, sequence, sessionId: "large", createdAt: sequence, role: "user" as const, kind: "message" as const, title: "You", text });
    db.replaceSessionMessages("large", Array.from({ length: 1000 }, (_, i) => row(`old_${i}`, i + 1, "x".repeat(24000))));
    db.loadSessionMessages = () => { throw new Error("Full-session hydration would exceed the memory budget"); };
    const Store = loadClass("MessageStore", "\nclass OutboxProcessor", {
      normalizeRunRunner: (v: string) => v || "codex", normalizeAttachmentRefs: (v: unknown) => v || [],
      normalizeRunListName: (v: string) => v, previewText: (v: string) => v.slice(0, 140),
      loadCodexSessionTranscript: () => null, clearMessageErrorMeta: () => undefined,
      SESSION_INDEX_PERSIST_DEBOUNCE_MS: 500, setTimeout, clearTimeout,
    });
    store = new Store(db, () => {});
    const state = store.ensureSession("large", { title: "Large chat", workspace: "/tmp", status: "completed", runner: "codex", sourceTag: "in-app", sourceRaw: "in-app" });
    state.item.messageCount = 1000;
    state.messagesHydrated = false;
    const sent = store.acceptOutgoingMessage("large", { text: "next", workspace: "/tmp", runner: "codex" });
    assert.equal(sent.sequence, 1001);
    store.markMessagePending("large", sent.id);
    store.bindMessageToRun("large", sent.id, "run-1");
    store.markMessageSent("large", sent.id);
    const first = store.upsertGeneratedMessage("large", { id: "assistant-1", createdAt: 2000, role: "assistant", kind: "message", text: "partial" });
    const final = store.upsertGeneratedMessage("large", { id: "assistant-1", createdAt: 2000, role: "assistant", kind: "message", text: "complete" });
    assert.equal(first.sequence, 1002);
    assert.equal(final.sequence, first.sequence, "streaming updates keep a stable order");
    assert.equal(db.getMessage("large", "assistant-1")?.text, "complete");
    assert.equal(db.countMessages("large"), 1002);
    assert.equal(state.item.messageCount, 1002);
    assert.equal(state.messages.length, 0);
    assert.equal(state.messageIds.size, 0);
    assert.equal(db.getMessage("large", sent.id)?.deliveryStatus, "sent");
    assert.equal(db.getMessagesPage({ sessionId: "large", limit: 5 }).messages.length, 5);
  } finally { if (store?.snapshotTimer) clearTimeout(store.snapshotTimer); db.close(); }
});

test("a full agent pool leaves messages queued without retries or a busy loop", async () => {
  const Processor = loadClass("OutboxProcessor", "\nclass MessageProjector", {});
  const processor = Object.create(Processor.prototype);
  processor.items = [{ id: "queued", sessionId: "s1", status: "pending", attempts: 0, nextAttemptAt: 0 }];
  processor.busySessionIds = new Set();
  processor.runManager = { hasCapacity: () => false, isSessionActive: () => false };
  let delay = 0;
  processor.scheduleProcessing = (ms: number) => { delay = ms; };
  await processor.processReadyItems();
  assert.equal(processor.items[0].status, "pending");
  assert.equal(processor.items[0].attempts, 0);
  assert.equal(delay, 5000, "bounded retry wakes when memory becomes available");
});
