import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function containsPath(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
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
  const top = spawnSync("git", ["--no-optional-locks", "-C", real, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  return top.status === 0 && top.stdout.trim() ? fs.realpathSync(top.stdout.trim()) : real;
}

/**
 * Resolve the canonical main repository root across linked Git worktrees.
 * Falls back to `resolveWorktree(dir)` for non-Git directories or bare repositories.
 */
export function resolveRepoRoot(dir?: string): string {
  const worktree = resolveWorktree(dir);
  const common = spawnSync("git", ["--no-optional-locks", "-C", worktree, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
  });
  if (common.status !== 0 || !common.stdout.trim()) return worktree;
  const resolvedCommon = path.resolve(worktree, common.stdout.trim());
  if (!fs.existsSync(resolvedCommon)) return worktree;
  const realCommon = fs.realpathSync(resolvedCommon);
  if (path.basename(realCommon) === ".git") {
    const parent = path.dirname(realCommon);
    if (fs.existsSync(parent)) return fs.realpathSync(parent);
  }
  const configured = spawnSync(
    "git",
    ["--no-optional-locks", `--git-dir=${realCommon}`, "config", "--get", "core.worktree"],
    { encoding: "utf8" },
  );
  if (configured.status === 0 && configured.stdout.trim()) {
    const candidate = path.resolve(realCommon, configured.stdout.trim());
    if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
  }
  return worktree;
}

export function computeProjectSlug(worktree: string): string {
  const real = resolveWorktree(worktree);
  const base = path.basename(real).replace(/[^a-zA-Z0-9._-]+/g, "_") || "root";
  const shortHash = crypto.createHash("sha1").update(real).digest("hex").slice(0, 8);
  return `${base}-${shortHash}`;
}

export function currentGitHead(worktree: string): string {
  const res = spawnSync("git", ["--no-optional-locks", "-C", worktree, "rev-parse", "--verify", "HEAD"], {
    encoding: "utf8",
  });
  return res.status === 0 ? res.stdout.trim() : "";
}

/**
 * Resolve any valid Git revision expression (SHA, branch, tag, `HEAD~2`, etc.) to a 40-char commit SHA.
 * Rejects leading-dash strings so user-supplied revisions are never parsed as flags.
 */
export function resolveGitCommit(repoDir: string, rev: string): string | null {
  const trimmed = rev.trim();
  if (!trimmed || trimmed.startsWith("-")) return null;
  const res = spawnSync(
    "git",
    ["--no-optional-locks", "-C", repoDir, "rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`],
    { encoding: "utf8" },
  );
  const sha = res.status === 0 ? res.stdout.trim() : "";
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

export function repoHasCommit(repoDir: string, rev: string): boolean {
  if (!/^[0-9a-f]{7,40}$/i.test(rev.trim())) return false;
  return resolveGitCommit(repoDir, rev) !== null;
}

export function defaultReviewScope(worktree: string, baseRev?: string): string {
  if (baseRev) {
    return `changes since \`${baseRev}\` (\`git diff ${baseRev}\` plus untracked non-ignored files via \`git ls-files --others --exclude-standard\`)`;
  }
  const status = spawnSync("git", ["--no-optional-locks", "-C", worktree, "status", "--porcelain"], {
    encoding: "utf8",
  });
  if (status.status === 0 && status.stdout.trim()) {
    return "uncommitted working-tree changes (`git diff HEAD` plus untracked non-ignored files via `git ls-files --others --exclude-standard`)";
  }
  const head = currentGitHead(worktree);
  if (head) {
    return `latest commit \`${head.slice(0, 12)}\` (\`git show HEAD\`) against the task brief`;
  }
  return "files in the candidate working directory against the task brief";
}

const TEST_DIR_SEGMENT_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?|fixtures?|golden|testdata|src\/test[^/]*|src\/androidTest[^/]*)(?:\/|$)/i;
const TEST_FILE_PREFIX_RE = /^test[_.-]/i;
const TEST_FILE_INFIX_RE = /[_.-](?:test|tests|spec|specs)\.[^./]+$/i;
const TEST_FILE_CAMEL_RE =
  /(?:Test|Tests|Spec|Specs|Fixture|Fixtures)\.(?:kt|java|scala|groovy|ts|tsx|js|jsx|mjs|cjs|py|rs|go|rb|cs|swift|cpp|cc|cxx|h|hpp)$/;
const GOLDEN_EXT_RE = /\.(?:snap|golden)$/i;

export function isTestOrFixturePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!normalized) return false;
  if (TEST_DIR_SEGMENT_RE.test(normalized)) return true;
  const base = path.posix.basename(normalized);
  return (
    TEST_FILE_PREFIX_RE.test(base) ||
    TEST_FILE_INFIX_RE.test(base) ||
    TEST_FILE_CAMEL_RE.test(base) ||
    GOLDEN_EXT_RE.test(base)
  );
}

export const SKIP_MARKER_RE =
  /(?:@(?:Ignore|Disabled)\b|\b(?:test|it|describe)\.(?:skip|todo)\s*\(|#\[\s*ignore\b|\bpytest\.mark\.(?:skip|xfail)\b|\bt\.Skip(?:Now|f)?\s*\()/;

export function isTrivialTestLine(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (/^(?:\/\/|#|\/\*|\*|\*\/|<!--|-->)/.test(trimmed)) return true;
  if (/^(?:import|package)\s+/.test(trimmed)) return true;
  return false;
}

export function countSubstantiveTestLines(text: string): number {
  let count = 0;
  let inBlockComment = false;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (inBlockComment) {
      const closeIdx = line.indexOf("*/");
      if (closeIdx < 0) continue;
      inBlockComment = false;
      line = line.slice(closeIdx + 2).trim();
      if (!line) continue;
    }
    if (line.startsWith("/*")) {
      const closeIdx = line.indexOf("*/", 2);
      if (closeIdx < 0) {
        inBlockComment = true;
        continue;
      }
      line = line.slice(closeIdx + 2).trim();
      if (!line) continue;
    }
    if (isTrivialTestLine(line)) continue;
    if (SKIP_MARKER_RE.test(line)) continue;
    count += 1;
  }
  return count;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "/dev/null") return "/dev/null";
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function stripDiffPrefix(rawPath: string, prefix: "a/" | "b/"): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === "/dev/null") return unquoted;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

export interface TestMutationFinding {
  path: string;
  kind: "modified" | "deleted";
  removedLines: number;
  addedSkipMarkers: number;
  excerpt: string[];
}

export interface TestMutationAudit {
  baseRev: string | null;
  mutations: TestMutationFinding[];
}

export function resolveAuditBaseRev(worktree: string, explicitBase?: string | null): string | null {
  const head = currentGitHead(worktree);
  if (!head) return null;
  if (explicitBase) {
    const resolved = resolveGitCommit(worktree, explicitBase);
    if (resolved) return resolved;
  }
  const status = spawnSync("git", ["--no-optional-locks", "-C", worktree, "status", "--porcelain"], {
    encoding: "utf8",
  });
  if (status.status === 0 && status.stdout.trim()) return head;
  return resolveGitCommit(worktree, "HEAD~1") ?? head;
}

/**
 * Inspect modifications or deletions of pre-existing test/fixture files relative to `baseRev`.
 * Newly created test files and purely additive `@Test` blocks (`removedLines === 0` and no skip
 * annotations) are excluded so routine test additions produce zero noise.
 */
export function auditTestMutations(worktree: string, explicitBase?: string | null): TestMutationAudit {
  const baseRev = resolveAuditBaseRev(worktree, explicitBase);
  if (!baseRev) return { baseRev: null, mutations: [] };

  const diff = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "-C",
      worktree,
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=1",
      baseRev,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (diff.status !== 0 || !diff.stdout) return { baseRev, mutations: [] };
  return parseTestMutations(diff.stdout, baseRev);
}

export function parseTestMutations(diffText: string, baseRev: string): TestMutationAudit {
  const mutations: TestMutationFinding[] = [];
  let oldPath = "";
  let newPath = "";
  let inRelevantExistingFile = false;
  let removedLines = 0;
  let addedSkipMarkers = 0;
  let excerpt: string[] = [];

  const flushCurrent = () => {
    if (!inRelevantExistingFile) return;
    const isDeleted = newPath === "/dev/null";
    if (isDeleted || removedLines > 0 || addedSkipMarkers > 0) {
      mutations.push({
        path: isDeleted ? oldPath : newPath || oldPath,
        kind: isDeleted ? "deleted" : "modified",
        removedLines,
        addedSkipMarkers,
        excerpt,
      });
    }
    inRelevantExistingFile = false;
    removedLines = 0;
    addedSkipMarkers = 0;
    excerpt = [];
  };

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flushCurrent();
      oldPath = "";
      newPath = "";
      continue;
    }
    if (line.startsWith("--- ")) {
      oldPath = stripDiffPrefix(line.slice(4), "a/");
      continue;
    }
    if (line.startsWith("+++ ")) {
      newPath = stripDiffPrefix(line.slice(4), "b/");
      inRelevantExistingFile =
        Boolean(oldPath) &&
        oldPath !== "/dev/null" &&
        (isTestOrFixturePath(oldPath) || (newPath !== "/dev/null" && isTestOrFixturePath(newPath)));
      continue;
    }
    if (!inRelevantExistingFile) continue;

    if (line.startsWith("@@ ")) {
      if (excerpt.length < 10) excerpt.push(line);
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      const body = line.slice(1);
      if (!isTrivialTestLine(body)) {
        removedLines += 1;
        if (excerpt.length < 12) excerpt.push(line.slice(0, 180));
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const body = line.slice(1);
      if (SKIP_MARKER_RE.test(body)) {
        addedSkipMarkers += 1;
      }
      if ((SKIP_MARKER_RE.test(body) || removedLines > 0) && excerpt.length < 12) {
        excerpt.push(line.slice(0, 180));
      }
    }
  }
  flushCurrent();

  return { baseRev, mutations };
}

export function formatTestMutationSection(audit: TestMutationAudit, maxBytes = 4096): string {
  if (audit.mutations.length === 0) return "";
  const baseLabel = audit.baseRev ? `\`${audit.baseRev.slice(0, 12)}\`` : "baseline";
  const lines: string[] = [
    "## Baseline Test & Fixture Mutation Audit (auto-generated)",
    "",
    `Pre-existing test or fixture files were modified, skipped, or deleted relative to ${baseLabel}. Verify every change below against the brief: shrinking existing test inputs, loosening assertions or tolerances, regenerating golden outputs from the candidate, or skipping failing cases without explicit brief authorization is a defect.`,
    "",
  ];
  let used = Buffer.byteLength(lines.join("\n"), "utf8");
  for (const m of audit.mutations) {
    const details = [
      m.kind === "deleted" ? "deleted file" : null,
      m.removedLines > 0 ? `${m.removedLines} removed/altered line(s)` : null,
      m.addedSkipMarkers > 0 ? `${m.addedSkipMarkers} added skip/ignore marker(s)` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const block = [
      `- \`${m.path}\` (${details})`,
      ...(m.excerpt.length > 0 ? ["  ```diff", ...m.excerpt.map((ln) => `  ${ln}`), "  ```"] : []),
    ].join("\n");
    const blockBytes = Buffer.byteLength(block, "utf8") + 1;
    if (used + blockBytes > maxBytes) {
      lines.push(`- ...(additional mutated test files omitted; run \`git diff ${audit.baseRev ?? ""}\` to inspect all)`);
      break;
    }
    lines.push(block);
    used += blockBytes;
  }
  return lines.join("\n");
}

function gitBlobHash(kind: "blob", content: Buffer): string {
  const hash = crypto.createHash("sha1");
  hash.update(`${kind} ${content.length}\0`);
  hash.update(content);
  return hash.digest("hex");
}

function hashWorkingEntry(fullPath: string): { state: string; content: Buffer | null } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(fullPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "deleted", content: null };
    throw err;
  }
  if (st.isSymbolicLink()) {
    const target = Buffer.from(fs.readlinkSync(fullPath), "utf8");
    return { state: `120000:${gitBlobHash("blob", target)}`, content: null };
  }
  if (st.isFile()) {
    const mode = st.mode & 0o111 ? "100755" : "100644";
    const buf = fs.readFileSync(fullPath);
    return { state: `${mode}:${gitBlobHash("blob", buf)}`, content: buf };
  }
  if (st.isDirectory()) {
    const subHead = currentGitHead(fullPath);
    return { state: subHead ? `160000:${subHead}` : "dir", content: null };
  }
  return { state: "other", content: null };
}

const EPHEMERAL_UNTRACKED_BUILD_DIR_RE =
  /(?:^|\/)(?:build|dist|target|out|coverage|\.gradle|node_modules|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.nuxt|\.turbo|\.cache)(?:\/|$)/;

export interface CandidateSnapshot {
  head: string;
  headTree: string;
  /** Map of dirty/untracked relative paths to `<gitMode>:<gitBlobSha1>` or `"deleted"`. */
  dirty: Record<string, string>;
  /** Map of dirty tracked-only relative paths (`??` untracked excluded). */
  trackedDirty: Record<string, string>;
  /** Substantive code line counts for dirty test/fixture files to verify real post-REJECT regression additions. */
  dirtyTestLines?: Record<string, number>;
  /** 64-char SHA-256 content fingerprint of `headTree` + sorted `dirty` entries. */
  fingerprint: string;
}

export function captureCandidateSnapshot(
  worktree: string,
  opts?: { excludeUntrackedUnder?: string[]; excludeUntrackedBuildDirs?: boolean },
): CandidateSnapshot | null {
  const real = resolveWorktree(worktree);
  const head = currentGitHead(real);
  const treeRes = head
    ? spawnSync("git", ["--no-optional-locks", "-C", real, "rev-parse", "--verify", "HEAD^{tree}"], {
        encoding: "utf8",
      })
    : null;
  const headTree = treeRes && treeRes.status === 0 ? treeRes.stdout.trim() : "";

  const status = spawnSync(
    "git",
    ["--no-optional-locks", "-C", real, "status", "--porcelain=v1", "-z", "-uall"],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (status.status !== 0) {
    return null;
  }

  const excludedRoots = (opts?.excludeUntrackedUnder ?? []).map((p) => path.resolve(real, p));
  const ignoreBuildDirs = opts?.excludeUntrackedBuildDirs ?? true;
  const pathMeta = new Map<string, { untracked: boolean }>();
  const tokens = status.stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const relPath = entry.slice(3);
    const isUntracked = xy === "??";
    if (isUntracked) {
      const normalized = relPath.replace(/\\/g, "/");
      if (ignoreBuildDirs && EPHEMERAL_UNTRACKED_BUILD_DIR_RE.test(normalized)) {
        continue;
      }
      if (excludedRoots.length > 0) {
        const abs = path.resolve(real, relPath);
        if (excludedRoots.some((root) => containsPath(root, abs))) continue;
      }
    }
    const prev = pathMeta.get(relPath);
    pathMeta.set(relPath, { untracked: prev ? prev.untracked && isUntracked : isUntracked });
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      const origPath = tokens[i + 1];
      if (origPath) {
        pathMeta.set(origPath, { untracked: false });
        i += 1;
      }
    }
  }

  const dirty: Record<string, string> = {};
  const trackedDirty: Record<string, string> = {};
  const dirtyTestLines: Record<string, number> = {};
  const sortedPaths = [...pathMeta.keys()].sort();
  const hasher = crypto.createHash("sha256");
  hasher.update(`tree:${headTree}\0`);

  for (const rel of sortedPaths) {
    const { state, content } = hashWorkingEntry(path.join(real, rel));
    dirty[rel] = state;
    if (!pathMeta.get(rel)!.untracked) {
      trackedDirty[rel] = state;
    }
    if (content !== null && isTestOrFixturePath(rel)) {
      dirtyTestLines[rel] = countSubstantiveTestLines(content.toString("utf8"));
    }
    hasher.update(`${rel}\0${state}\0`);
  }

  return {
    head,
    headTree,
    dirty,
    trackedDirty,
    dirtyTestLines,
    fingerprint: hasher.digest("hex"),
  };
}

function readCommittedTreeEntries(
  worktree: string,
  commitSha: string,
  paths: string[],
): { ok: true; entries: Map<string, string> } | { ok: false } {
  const result = new Map<string, string>();
  if (paths.length === 0) return { ok: true, entries: result };
  if (!commitSha || !repoHasCommit(worktree, commitSha)) return { ok: false };
  const ls = spawnSync(
    "git",
    ["--no-optional-locks", "-C", worktree, "ls-tree", "-z", commitSha, "--", ...paths],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (ls.status !== 0) return { ok: false };
  if (!ls.stdout) return { ok: true, entries: result };
  for (const rec of ls.stdout.split("\0")) {
    if (!rec) continue;
    const tabIdx = rec.indexOf("\t");
    if (tabIdx <= 0) continue;
    const header = rec.slice(0, tabIdx).trim().split(/\s+/);
    const mode = header[0];
    const sha = header[2];
    const filePath = rec.slice(tabIdx + 1);
    if (mode && sha && filePath) {
      result.set(filePath, `${mode}:${sha}`);
    }
  }
  return { ok: true, entries: result };
}

export type CandidateDiffResult =
  | { ok: true; changedFiles: string[] }
  | { ok: false; reason: string };

/**
 * Compute exact file-level content differences between two candidate snapshots, remaining
 * accurate across uncommitted working-tree edits AND subsequent `git commit` of identical content.
 * Returns `{ ok: false }` whenever either base commit is unreadable so callers never misreport `matched`.
 */
export function diffCandidateSnapshots(
  worktree: string,
  older: Pick<CandidateSnapshot, "head" | "headTree" | "dirty" | "fingerprint">,
  newer: Pick<CandidateSnapshot, "head" | "headTree" | "dirty" | "fingerprint">,
): CandidateDiffResult {
  if (!older.head || !newer.head || !older.headTree || !newer.headTree) {
    return { ok: false, reason: "missing_head_tree" };
  }
  if (!repoHasCommit(worktree, newer.head) || !repoHasCommit(worktree, older.head)) {
    return { ok: false, reason: "missing_commit" };
  }
  if (older.fingerprint === newer.fingerprint && older.headTree === newer.headTree) {
    return { ok: true, changedFiles: [] };
  }

  const candidatePaths = new Set<string>([
    ...Object.keys(older.dirty),
    ...Object.keys(newer.dirty),
  ]);

  if (older.head !== newer.head) {
    const diffNames = spawnSync(
      "git",
      ["--no-optional-locks", "-C", worktree, "diff", "--name-only", "-z", older.head, newer.head],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    if (diffNames.status !== 0) {
      return { ok: false, reason: "git_diff_failed" };
    }
    if (diffNames.stdout) {
      for (const p of diffNames.stdout.split("\0")) {
        if (p) candidatePaths.add(p);
      }
    }
  }

  const allPaths = [...candidatePaths].sort();
  if (allPaths.length === 0) return { ok: true, changedFiles: [] };

  const needOlderTree = allPaths.filter((p) => !(p in older.dirty));
  const needNewerTree = allPaths.filter((p) => !(p in newer.dirty));
  const olderCommitted = readCommittedTreeEntries(worktree, older.head, needOlderTree);
  const newerCommitted = readCommittedTreeEntries(worktree, newer.head, needNewerTree);
  if (!olderCommitted.ok || !newerCommitted.ok) {
    return { ok: false, reason: "git_ls_tree_failed" };
  }

  const changed: string[] = [];
  for (const p of allPaths) {
    const stateA = p in older.dirty ? older.dirty[p]! : (olderCommitted.entries.get(p) ?? "deleted");
    const stateB = p in newer.dirty ? newer.dirty[p]! : (newerCommitted.entries.get(p) ?? "deleted");
    if (stateA !== stateB) changed.push(p);
  }
  return { ok: true, changedFiles: changed };
}
