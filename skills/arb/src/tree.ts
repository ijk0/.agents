import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function containsPath(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export function overlappingTrees(a: string, b: string): boolean {
  return containsPath(a, b) || containsPath(b, a);
}

export function reviewBase(worktree: string): string {
  const git = (args: string[]) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", input: "" });
  const head = git(["rev-parse", "--verify", "HEAD"]);
  if (head.status === 0) return head.stdout.trim();
  const empty = git(["hash-object", "-t", "tree", "--stdin"]);
  return empty.status === 0 ? empty.stdout.trim() : "";
}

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
        hash.update(`F:${rel}:${fs.statSync(full).mode & 0o111}:`);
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
export function computeTreeHash(worktree: string, requireSubmodules = false): string {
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
    const addRes = spawnSync("git", ["-C", real, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "add", "-A"], { env, encoding: "utf8" });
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
    const hash = crypto.createHash("sha1").update(`${headOid}:${treeOid}`);
    // The superproject tree stores only gitlinks. Include the checked-out inputs,
    // including nested, embedded and newly added repositories.
    const entries = spawnSync("git", ["-C", real, "ls-tree", "-r", "-z", treeOid], {
      encoding: "utf8", maxBuffer: 128 * 1024 * 1024,
    });
    if (entries.status !== 0) throw new Error("cannot enumerate candidate gitlinks");
    const gitlinks = new Set<string>();
    for (const entry of entries.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const name = entry.slice(entry.indexOf("\t") + 1);
      gitlinks.add(name);
      const child = path.join(real, name);
      const present = fs.existsSync(child) && fs.realpathSync(child) === child &&
        fs.existsSync(path.join(child, ".git")) && resolveWorktree(child) === child;
      if (!present && requireSubmodules) throw new Error(`SUBMODULE_UNAVAILABLE: ${name}`);
      hash.update("\0" + name + "\0" + (present ? computeTreeHash(child, requireSubmodules) : "uninitialized"));
    }
    if (requireSubmodules && fs.existsSync(path.join(real, ".gitmodules"))) {
      const declared = spawnSync("git", ["-C", real, "config", "--null", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], {encoding:"utf8"});
      if (declared.status !== 0 && declared.status !== 1) throw new Error("cannot read candidate .gitmodules");
      for (const record of declared.stdout.split("\0").filter(Boolean)) {
        const name = record.slice(record.indexOf("\n") + 1);
        if (!gitlinks.has(name)) throw new Error(`SUBMODULE_UNAVAILABLE: ${name}`);
      }
    }
    return hash.digest("hex");
  } finally {
    try {
      fs.rmSync(tmpIndex, { force: true });
    } catch {
      // Ignore temp index cleanup failure.
    }
  }
}
