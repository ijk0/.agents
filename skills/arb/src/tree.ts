import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function containsPath(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function overlappingTrees(a: string, b: string): boolean {
  return containsPath(a, b) || containsPath(b, a);
}

export function resolveWorktree(dir?: string): string {
  const target = path.resolve(dir || process.cwd());
  if (!fs.existsSync(target)) {
    throw new Error(`worktree does not exist: ${target}`);
  }
  const real = fs.realpathSync(target);
  const top = spawnSync("git", ["-C", real, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return top.status === 0 && top.stdout.trim() ? fs.realpathSync(top.stdout.trim()) : real;
}

export function computeProjectSlug(worktree: string): string {
  const real = resolveWorktree(worktree);
  const base = path.basename(real).replace(/[^a-zA-Z0-9._-]+/g, "_") || "root";
  const shortHash = crypto.createHash("sha1").update(real).digest("hex").slice(0, 8);
  return `${base}-${shortHash}`;
}

export function currentGitHead(worktree: string): string {
  const res = spawnSync("git", ["-C", worktree, "rev-parse", "--verify", "HEAD"], {
    encoding: "utf8",
  });
  return res.status === 0 ? res.stdout.trim() : "";
}

export function defaultReviewScope(worktree: string, baseRev?: string): string {
  if (baseRev) {
    return `changes since \`${baseRev}\` (\`git diff ${baseRev}\` plus untracked non-ignored files via \`git ls-files --others --exclude-standard\`)`;
  }
  const status = spawnSync("git", ["-C", worktree, "status", "--porcelain"], { encoding: "utf8" });
  if (status.status === 0 && status.stdout.trim()) {
    return "uncommitted working-tree changes (`git diff HEAD` plus untracked non-ignored files via `git ls-files --others --exclude-standard`)";
  }
  const head = currentGitHead(worktree);
  if (head) {
    return `latest commit \`${head.slice(0, 12)}\` (\`git show HEAD\`) against the task brief`;
  }
  return "files in the candidate working directory against the task brief";
}
