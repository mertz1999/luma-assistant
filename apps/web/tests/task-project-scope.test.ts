import test from "node:test";
import assert from "node:assert/strict";
import { allTaskPages, projectItems } from "../src/tasks/project-scope.js";

test("ALL collects every project in project order with at most four reads at once", async () => {
  let active = 0, peak = 0;
  const projects = Array.from({ length: 11 }, (_, i) => ({ id: `p${i}` }));
  const result = await projectItems("", async () => projects, async id => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, id === "p0" ? 10 : 1));
    active--;
    return [{ projectId: id }];
  });
  assert.equal(peak, 4);
  assert.deepEqual(result.map(item => item.projectId), projects.map(p => p.id));
});

test("an explicit project stays scoped and an empty account makes no task requests", async () => {
  assert.deepEqual(await projectItems("selected", async () => { throw Error("must not list projects"); }, async id => [id]), ["selected"]);
  assert.deepEqual(await projectItems("", async () => [], async () => { throw Error("must not read tasks"); }), []);
});

test("a failed project is reported instead of presenting an incomplete ALL list", async () => {
  await assert.rejects(projectItems("", async () => [{ id: "a" }, { id: "b" }], async id => {
    if (id === "b") throw Error("project unavailable");
    return [id];
  }), /project unavailable/);
});

test("ALL follows task pagination past the old 200-task limit", async () => {
  const tasks = Array.from({ length: 453 }, (_, i) => i);
  const offsets: number[] = [];
  const result = await allTaskPages(async (offset, limit) => {
    offsets.push(offset); return tasks.slice(offset, offset + limit);
  });
  assert.deepEqual(result, tasks);
  assert.deepEqual(offsets, [0, 200, 400]);
});
