import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunCapacity, type MemorySample } from "../src/run-capacity.js";

const MiB = 1024 * 1024;
function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-capacity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 0;
  let memory: MemorySample | null = { limit: 4096 * MiB, used: 2500 * MiB, reclaimable: 512 * MiB, hostAvailable: 3000 * MiB };
  const file = path.join(dir, "capacity.json");
  const defaults = { maxConcurrentRuns: 4, reserveMemoryMb: 768, memoryPerRunMb: 512 };
  const policy = new RunCapacity(file, defaults, () => memory, () => now);
  return { policy, file, defaults, advance: (ms: number) => now += ms, sample: (value: MemorySample | null) => memory = value };
}

test("four chats can run concurrently while a fifth waits", t => {
  const { policy } = setup(t);
  assert.equal(policy.status(3).canStart, true);
  assert.equal(policy.status(4).canStart, false);
  assert.equal(policy.status(4).reason, "slots");
});

test("low pod memory blocks only new starts and automatically recovers", t => {
  const { policy, sample } = setup(t);
  sample({ limit: 4096 * MiB, used: 3700 * MiB, reclaimable: 100 * MiB, hostAvailable: 3000 * MiB });
  assert.equal(policy.status(2).reason, "memory");
  assert.equal(policy.status(2).activeRuns, 2, "admission does not stop existing jobs");
  sample({ limit: 4096 * MiB, used: 2500 * MiB, reclaimable: 512 * MiB, hostAvailable: 3000 * MiB });
  assert.equal(policy.status(2).canStart, true);
});

test("startup reservations stop several simultaneous admissions overspending the same memory", t => {
  const { policy, advance } = setup(t);
  assert.equal(policy.status(1).canStart, true);
  policy.reserveStart();
  assert.equal(policy.status(2).canStart, true);
  policy.reserveStart();
  assert.equal(policy.status(3).reason, "memory");
  advance(30_000);
  assert.equal(policy.status(3).canStart, true);
});

test("host pressure and unreadable cgroups fail closed when the cloud guard is enabled", t => {
  const { policy, sample } = setup(t);
  sample({ limit: 4096 * MiB, used: 1000 * MiB, reclaimable: 0, hostAvailable: 900 * MiB });
  assert.equal(policy.status(1).reason, "host-memory");
  sample(null);
  assert.equal(policy.status(1).reason, "metrics-unavailable");
});

test("settings update live, persist over restart and ignore invalid file writes", t => {
  const { policy, file, defaults, advance } = setup(t);
  policy.update({ ...defaults, maxConcurrentRuns: 6 });
  assert.equal(policy.status(4).canStart, true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).maxConcurrentRuns, 6);
  const restarted = new RunCapacity(file, defaults);
  assert.equal(restarted.getSettings().maxConcurrentRuns, 6);
  fs.writeFileSync(file, '{"maxConcurrentRuns":1000}');
  advance(1001);
  assert.equal(policy.getSettings().maxConcurrentRuns, 6);
  assert.throws(() => policy.update({ ...defaults, maxConcurrentRuns: 0 }));
});

test("local deployments can retain slot-only admission without Linux cgroups", t => {
  const { file, defaults } = setup(t);
  const policy = new RunCapacity(file, { ...defaults, reserveMemoryMb: 0 }, () => null);
  assert.equal(policy.status(3).canStart, true);
});


test("production policy cannot be disabled by rewritten env or a stale saved setting", t => {
  const { file, defaults } = setup(t);
  fs.writeFileSync(file, JSON.stringify({ ...defaults, reserveMemoryMb: 0 }));
  const policy = new RunCapacity(file, defaults, () => null, Date.now, 768);
  assert.equal(policy.getSettings().reserveMemoryMb, 768);
  assert.equal(policy.status(2).reason, "metrics-unavailable");
  assert.throws(() => policy.update({ ...defaults, reserveMemoryMb: 0 }), /at least 768/);
});

test("deployment lease pauses new starts, preserves active runs and expires safely", t => {
  const { file, policy, advance } = setup(t);
  fs.writeFileSync(path.join(path.dirname(file), "deployment-drain.json"), JSON.stringify({ expiresAt: 1000 }));
  assert.equal(policy.status(2).reason, "deployment");
  assert.equal(policy.status(2).activeRuns, 2);
  advance(1001);
  assert.equal(policy.status(2).canStart, true);
});
