import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { makeRpcFair } from "../src/fair-rpc.js";

test("adjacent deltas merge losslessly and terminal events stay ordered", async () => {
  const stream = new PassThrough();
  const seen: any[] = [];
  const rpc = { child: { stdout: stream }, onMessage: (m: any) => seen.push(m) };
  makeRpcFair(rpc);
  makeRpcFair(rpc);
  rpc.onMessage = m => seen.push(m);
  for (let i = 0; i < 1000; i++) rpc.onMessage({ method: "item/agentMessage/delta", params: { itemId: "a", delta: String(i) + "," } });
  rpc.onMessage({ method: "turn/completed", params: {} });
  const ended = once(stream, "end"); stream.end();
  await ended;
  assert.equal(seen.length, 2);
  assert.equal(seen[0].params.delta, Array.from({ length: 1000 }, (_, i) => String(i) + ",").join(""));
  assert.equal(seen[1].method, "turn/completed");
});

test("different items are never merged and notification processing yields to I/O", async () => {
  const stream = new PassThrough(); let count = 0;
  const rpc = { child: { stdout: stream }, onMessage: (_m: any) => { const until = Date.now() + 1; while (Date.now() < until) {} count++; } };
  makeRpcFair(rpc);
  for (let i = 0; i < 100; i++) rpc.onMessage({ method: "item/agentMessage/delta", params: { itemId: String(i), delta: "x" } });
  await new Promise(r => setImmediate(r));
  assert.ok(count > 0 && count < 100);
  const ended = once(stream, "end"); stream.end(); await ended;
  assert.equal(count, 100);
});
