import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectStore, ProjectError } from "../src/project-store.js";
import { TaskStore } from "../src/task-store.js";

const status = (code: number) => (error: unknown) => error instanceof ProjectError && error.status === code;
function setup() {
  const projects = new ProjectStore(":memory:");
  const tasks = new TaskStore(projects.db);
  const project = projects.createProject({ name: "Platform", instructions: "", allowAgentMemory: true });
  return { projects, tasks, project, close: () => projects.close() };
}

test("tasks are created with sequence, defaults, spec revision 1, and knowledge-folder fields", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "Add auth", spec: "# Spec", acceptanceCriteria: "- works", priority: "P1" });
    assert.equal(task.seq, 1); assert.equal(task.status, "BACKLOG"); assert.equal(task.reviewStatus, "NONE");
    assert.equal(task.deploymentStatus, "NONE"); assert.equal(task.priority, "P1"); assert.equal(task.specRevision, 1);
    assert.equal(task.maxAttempts, 3); assert.equal(task.revision, 1);
    assert.equal(tasks.specHistory(project.id, task.id).length, 1);
    const second = tasks.createTask(project.id, { title: "Second" });
    assert.equal(second.seq, 2);
    assert.equal(tasks.listTasks(project.id).length, 2);
  } finally { close(); }
});

test("task spec edits bump the spec revision and are recorded; config-only edits do not", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "T", spec: "v1" });
    const edited = tasks.updateTask(project.id, task.id, { ...task, spec: "v2", expectedRevision: 1, reason: "Clarify" });
    assert.equal(edited.specRevision, 2); assert.equal(edited.revision, 2);
    assert.equal(tasks.specHistory(project.id, task.id).length, 2);
    const configOnly = tasks.updateTask(project.id, edited.id, { ...edited, maxAttempts: 5, expectedRevision: 2 });
    assert.equal(configOnly.specRevision, 2, "config change keeps spec revision");
    assert.equal(configOnly.maxAttempts, 5);
    assert.throws(() => tasks.updateTask(project.id, task.id, { ...configOnly, expectedRevision: 1 }), status(409));
  } finally { close(); }
});

test("dependencies validate project membership, reject self and cycles", () => {
  const { tasks, project, close } = setup();
  try {
    const a = tasks.createTask(project.id, { title: "A" });
    const b = tasks.createTask(project.id, { title: "B", dependencies: [a.id] });
    assert.deepEqual(b.dependencies, [a.id]);
    assert.throws(() => tasks.updateTask(project.id, a.id, { ...a, dependencies: [a.id], expectedRevision: 1 }), status(400));
    assert.throws(() => tasks.updateTask(project.id, a.id, { ...a, dependencies: [b.id], expectedRevision: 1 }), status(400)); // cycle a->b->a
    assert.throws(() => tasks.createTask(project.id, { title: "C", dependencies: ["missing"] }), status(400));
  } finally { close(); }
});

test("manual reorder places tasks relative to a sibling", () => {
  const { tasks, project, close } = setup();
  try {
    const a = tasks.createTask(project.id, { title: "A" });
    const b = tasks.createTask(project.id, { title: "B" });
    const c = tasks.createTask(project.id, { title: "C" });
    assert.deepEqual(tasks.listTasks(project.id).map(t => t.title), ["A", "B", "C"]);
    tasks.reorderTask(project.id, c.id, { afterTaskId: null }); // move C to top
    assert.deepEqual(tasks.listTasks(project.id).map(t => t.title), ["C", "A", "B"]);
    tasks.reorderTask(project.id, a.id, { afterTaskId: b.id }); // move A right after B
    assert.deepEqual(tasks.listTasks(project.id).map(t => t.title), ["C", "B", "A"]);
  } finally { close(); }
});

test("duplicate, archive, cancel and comments behave and stay project-scoped", () => {
  const { tasks, projects, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "Ship", spec: "do it", dependencies: [] });
    const copy = tasks.duplicateTask(project.id, task.id);
    assert.equal(copy.title, "Ship (copy)"); assert.equal(copy.spec, "do it"); assert.notEqual(copy.id, task.id);
    const archived = tasks.archiveTask(project.id, task.id, { expectedRevision: task.revision });
    assert.ok(archived.archivedAt);
    assert.equal(tasks.listTasks(project.id).some(t => t.id === task.id), false);
    assert.equal(tasks.listTasks(project.id, { includeArchived: true }).some(t => t.id === task.id), true);
    const cancelled = tasks.cancelTask(project.id, copy.id, { expectedRevision: copy.revision });
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(tasks.listTasks(project.id).some(t => t.id === copy.id), false, "cancelled hidden by default");
    const comment = tasks.addComment(project.id, copy.id, { body: "Looks good" }, { kind: "session", sessionId: "s1", runId: "r1" });
    assert.equal(comment.authorKind, "session"); assert.equal(comment.sessionId, "s1");
    assert.equal(tasks.listComments(project.id, copy.id).length, 1);
    const other = projects.createProject({ name: "Other", instructions: "", allowAgentMemory: true });
    assert.throws(() => tasks.getTask(other.id, task.id), status(404));
  } finally { close(); }
});

test("specification snapshot freezes the spec for an active assignment", () => {
  const { tasks, project, close } = setup();
  try {
    const task = tasks.createTask(project.id, { title: "T", spec: "original" });
    const snapshot = tasks.snapshotSpecification(project.id, task.id);
    assert.equal(snapshot.spec, "original"); assert.equal(snapshot.specRevision, 1);
    const withSnapshot = tasks.getTask(project.id, task.id);
    assert.equal(withSnapshot.activeSnapshotId, snapshot.id);
    tasks.updateTask(project.id, task.id, { ...task, spec: "changed", expectedRevision: 1, reason: "edit" });
    assert.equal(tasks.getSnapshot(project.id, snapshot.id).spec, "original", "snapshot is immutable");
  } finally { close(); }
});
