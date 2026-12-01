import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function resolveWorktree(dir?: string): string {
  const target = path.resolve(dir || process.cwd());
  if (!fs.existsSync(target)) {
    throw new Error(`worktree does not exist: ${target}`);
  }
  const real = fs.realpathSync(target);
  const top = spawnSync("git", ["-C", real, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return top.status === 0 ? fs.realpathSync(top.stdout.trimEnd()) : real;
}

export function computeProjectSlug(worktree: string): string {
  const real = resolveWorktree(worktree);
  const base = path.basename(real).replace(/[^a-zA-Z0-9._-]+/g, "_") || "root";
  const shortHash = crypto.createHash("sha1").update(real).digest("hex").slice(0, 8);
  return `${base}-${shortHash}`;
}

function hashDirectoryFallback(rootDir: string): string {
  const hash = crypto.createHash("sha256");
  function walk(current: string) {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === ".DS_Store") continue;
      const full = path.join(current, ent.name);
      const rel = path.relative(rootDir, full);
      if (ent.isSymbolicLink()) {
        hash.update(`L:${rel}:${fs.readlinkSync(full)}\n`);
      } else if (ent.isDirectory()) {
        hash.update(`D:${rel}\n`);
        walk(full);
      } else if (ent.isFile()) {
        hash.update(`F:${rel}:`);
        hash.update(fs.readFileSync(full));
        hash.update("\n");
      }
    }
  }
  walk(rootDir);
  return hash.digest("hex").slice(0, 40);
}

/**
 * Computes a deterministic 40-char snapshot hash of the working tree
 * (HEAD + staged + unstaged + untracked non-ignored files) using a temporary
 * GIT_INDEX_FILE so the real .git/index is never modified.
 */
export function computeTreeHash(worktree: string): string {
  const real = resolveWorktree(worktree);
  const gitCheck = spawnSync("git", ["-C", real, "rev-parse", "--git-dir"], {
    encoding: "utf8",
  });
  if (gitCheck.status !== 0) {
    return hashDirectoryFallback(real);
  }

  const gitDirRaw = gitCheck.stdout.trim();
  const gitDir = path.resolve(real, gitDirRaw);
  const realIndex = path.join(gitDir, "index");
  const tmpIndex = path.join(
    os.tmpdir(),
    `arb-git-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  try {
    if (fs.existsSync(realIndex)) {
      // Git rechecks content only for entries not older than the index file.
      // A fresh copy would trust stale stat data for same-second, same-size
      // edits, so keep the original time. Stat first: a newer index copied
      // with an older time is only rechecked more often.
      const indexStat = fs.statSync(realIndex);
      fs.copyFileSync(realIndex, tmpIndex);
      fs.utimesSync(tmpIndex, indexStat.atime, indexStat.mtime);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    const addRes = spawnSync("git", ["-C", real, "add", "-A"], { env, encoding: "utf8" });
    if (addRes.status !== 0) {
      throw new Error(`cannot snapshot worktree: ${addRes.stderr.trim()}`);
    }
    const treeRes = spawnSync("git", ["-C", real, "write-tree"], { env, encoding: "utf8" });
    if (treeRes.status !== 0) {
      throw new Error(`cannot write snapshot tree: ${treeRes.stderr.trim()}`);
    }
    const headRes = spawnSync("git", ["-C", real, "rev-parse", "--verify", "HEAD"], {
      encoding: "utf8",
    });
    const headOid = headRes.status === 0 ? headRes.stdout.trim() : "NO_HEAD";
    const treeOid = treeRes.stdout.trim();
    return crypto.createHash("sha1").update(`${headOid}:${treeOid}`).digest("hex");
  } finally {
    try {
      fs.rmSync(tmpIndex, { force: true });
    } catch {
      // Ignore temp index cleanup failure.
    }
  }
}
