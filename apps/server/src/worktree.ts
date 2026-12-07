import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Gives each parallel autonomous execution its own git worktree + branch so two workers never
// modify the same working directory. Committed work lives on the branch and survives worktree
// removal; a worktree is NOT a security sandbox (that is enforced by runner permissions).
export class WorktreeManager {
  constructor(private readonly root: string) {}

  private git(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  isGitRepo(dir: string): boolean {
    if (!dir || !fs.existsSync(dir)) return false;
    try { return this.git(dir, ["rev-parse", "--is-inside-work-tree"]) === "true"; } catch { return false; }
  }

  // Create a fresh worktree checked out to a new branch off the repo's current HEAD.
  create(repoPath: string, branch: string, executionId: string): { path: string; branch: string } {
    if (!this.isGitRepo(repoPath)) throw new Error(`Not a git repository: ${repoPath}`);
    fs.mkdirSync(this.root, { recursive: true });
    const worktreePath = path.join(this.root, executionId);
    if (fs.existsSync(worktreePath)) throw new Error(`Worktree path already exists: ${worktreePath}`);
    this.git(repoPath, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
    return { path: worktreePath, branch };
  }

  // Remove the working directory (the branch is intentionally preserved so committed work is
  // not lost). Best-effort: falls back to a manual prune if git refuses.
  remove(repoPath: string, worktreePath: string): void {
    if (!worktreePath) return;
    try { this.git(repoPath, ["worktree", "remove", "--force", worktreePath]); }
    catch {
      try { fs.rmSync(worktreePath, { recursive: true, force: true }); this.git(repoPath, ["worktree", "prune"]); } catch { /* best effort */ }
    }
  }

  static branchName(seq: number, executionId: string): string {
    return `luma/task-${seq}-${executionId.slice(0, 8)}`;
  }
}
