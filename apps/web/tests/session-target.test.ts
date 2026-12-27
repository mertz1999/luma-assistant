import test from "node:test";
import assert from "node:assert/strict";
import type { SessionListItem } from "@luma/shared";
import { findSessionTarget } from "../src/lib/session-target.js";

const item = (id: string, latestRunId: string | null = null) => ({ id, latestRunId }) as SessionListItem;

test("a session outside the first page is resolved without loading transcripts", async () => {
  const calls: (string | null)[] = [];
  const found = await findSessionTarget({ sessionId: "older" }, async cursor => {
    calls.push(cursor);
    return { items: cursor ? [item("older")] : [item("new")], nextCursor: cursor ? null : "page2", approvals: [] };
  });
  assert.equal(found?.id, "older");
  assert.deepEqual(calls, [null, "page2"]);
});

test("provider aliases and execution run IDs resolve the same conversation", async () => {
  const page = async () => ({ items: [item("provider", "continued-run")], nextCursor: null, approvals: [] });
  assert.equal((await findSessionTarget({ sessionId: "initial", runId: "original-run" }, page, async () => ["provider"]))?.id, "provider");
  assert.equal((await findSessionTarget({ sessionId: "initial", runId: "continued-run" }, page))?.id, "provider");
});

test("a retained session opens even when its old run record is unavailable", async () => {
  const found = await findSessionTarget({ sessionId: "retained", runId: "removed" }, async () => ({ items: [item("retained")], nextCursor: null, approvals: [] }), async () => { throw Error("Run not found"); });
  assert.equal(found?.id, "retained");
});

test("missing targets and repeated cursors stop instead of opening a different chat", async () => {
  let reads = 0;
  const found = await findSessionTarget({ sessionId: "missing" }, async () => {
    reads++; return { items: [item("unrelated")], nextCursor: "repeated", approvals: [] };
  });
  assert.equal(found, null);
  assert.equal(reads, 2);
});
