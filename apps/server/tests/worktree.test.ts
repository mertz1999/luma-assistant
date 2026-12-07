import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorktreeManager } from "../src/worktree.js";

function gitAvailable(): boolean {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}

test("worktree manager isolates each execution on its own branch and cleans up the working dir", { skip: !gitAvailable() }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luma-wt-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git(["init", "-q"]); git(["config", "user.email", "t@t"]); git(["config", "user.name", "t"]);
  fs.writeFileSync(path.join(repo, "README.md"), "hi");
  git(["add", "."]); git(["commit", "-q", "-m", "init"]);

  const manager = new WorktreeManager(path.join(dir, "worktrees"));
  try {
    assert.equal(manager.isGitRepo(repo), true);
    assert.equal(manager.isGitRepo(dir), false);

    const branch = WorktreeManager.branchName(7, "exec-abcdef123456");
    const wt = manager.create(repo, branch, "exec-abcdef123456");
    assert.equal(fs.existsSync(wt.path), true, "worktree directory exists");
    assert.equal(fs.existsSync(path.join(wt.path, "README.md")), true, "repo content checked out");
    const branches = execFileSync("git", ["branch", "--list"], { cwd: repo, encoding: "utf8" });
    assert.ok(branches.includes(branch), "branch created");

    // Two executions get distinct directories.
    const wt2 = manager.create(repo, WorktreeManager.branchName(8, "exec-ffffffff0000"), "exec-ffffffff0000");
    assert.notEqual(wt.path, wt2.path);

    manager.remove(repo, wt.path);
    assert.equal(fs.existsSync(wt.path), false, "working dir removed");
    const after = execFileSync("git", ["branch", "--list"], { cwd: repo, encoding: "utf8" });
    assert.ok(after.includes(branch), "branch preserved after worktree removal (committed work survives)");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
