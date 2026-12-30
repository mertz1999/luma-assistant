import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { InFlightReads, withRequestDeadline } from "../src/lib/loading.js";

test("a stalled body times out after headers and a subsequent read can succeed", async t => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/stalled") { res.write('{"ok":'); return; }
    res.end('{"ok":true}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  const pool = new InFlightReads();
  await assert.rejects(pool.run("chat", async () => {
    await withRequestDeadline(async signal => (await fetch(`http://127.0.0.1:${port}/stalled`, { signal })).json(), { timeoutMs: 100 });
  }), /Loading timed out.*chat is safe.*retry/);
  let result: unknown;
  await pool.run("chat", async () => {
    result = await withRequestDeadline(async signal => (await fetch(`http://127.0.0.1:${port}/ready`, { signal })).json(), { timeoutMs: 1000 });
  });
  assert.deepEqual(result, { ok: true });
});

test("focus, reconnect and polling share one read while other chats remain independent", async () => {
  const pool = new InFlightReads();
  let count = 0, finish!: () => void;
  const operation = async () => { count++; await new Promise<void>(resolve => { finish = resolve; }); };
  const first = pool.run("chat-one", operation);
  assert.equal(pool.run("chat-one", operation), first);
  assert.equal(pool.run("chat-one", operation), first);
  let other = false;
  await pool.run("chat-two", async () => { other = true; });
  assert.equal(count, 1);
  assert.equal(other, true);
  finish();
  await first;
  await pool.run("chat-one", async () => { count++; });
  assert.equal(count, 2);
});

test("caller cancellation is preserved and does not poison later requests", async () => {
  const controller = new AbortController();
  const read = withRequestDeadline(signal => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }), { signal: controller.signal, timeoutMs: 1000 });
  controller.abort(new Error("Chat selection changed"));
  await assert.rejects(read, /Chat selection changed/);
  assert.equal(await withRequestDeadline(async () => 42), 42);
});
