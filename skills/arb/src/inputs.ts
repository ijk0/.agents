import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export type FileMap = Record<string, string>;
export type FileDelta = [path: string, before: string | null, after: string | null];
export const projectConfigNames = [".agents", ".claude", ".codex", ".gemini", ".mcp.json", ".pi"];

export function containsPath(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export function gitPaths(repo: string, args: string[]): string[] {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.stderr?.trim() || "cannot enumerate candidate inputs");
  return result.stdout.split("\0").filter(Boolean);
}

export function treeEntries(repo: string, revision: string): FileMap {
  const entries: FileMap = Object.create(null);
  for (const entry of gitPaths(repo, ["ls-tree", "-rz", revision])) {
    const split = entry.indexOf("\t");
    entries[entry.slice(split + 1)] = entry.slice(0, split);
  }
  return entries;
}

export function revisionFiles(repo: string, revision: string, submodules: Set<string>): FileMap {
  const files = treeEntries(repo, revision);
  for (const [name, entry] of Object.entries(files)) {
    const child = path.join(repo, name);
    if (!entry.startsWith("160000 ") || !submodules.has(child)) continue;
    const nested = revisionFiles(child, entry.split(" ")[2]!, submodules);
    for (const [file, value] of Object.entries(nested)) files[path.join(name, file)] = value;
  }
  return files;
}

export function fileChanges(before: FileMap, after: FileMap): FileDelta[] {
  const changes: FileDelta[] = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[name] !== after[name]) changes.push([name, before[name] ?? null, after[name] ?? null]);
  }
  return changes;
}

const readBuffer = Buffer.allocUnsafe(64 * 1024);

function digestFileDescriptor(fd: number, hash = crypto.createHash("sha256")): Buffer {
  for (let count; (count = fs.readSync(fd, readBuffer)) > 0;) hash.update(readBuffer.subarray(0, count));
  return hash.digest();
}

function fileDigest(file: string): string {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return "link:" + fs.readlinkSync(file);
  if (!st.isFile()) throw new Error("unsupported build input: " + file);
  const hash = crypto.createHash("sha256").update("file:" + (st.mode & 0o111) + "\0");
  const fd = fs.openSync(file, "r");
  try {
    return digestFileDescriptor(fd, hash).toString("hex");
  } finally {
    fs.closeSync(fd);
  }
}

// The read-only worktree hash excludes ignored files. Bind only the evidence the
// host named, including entries created or removed under a selected directory.
export function evidenceFingerprint(root: string): string {
  const hash = crypto.createHash("sha256");
  const version = (st: fs.BigIntStats) =>
    [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(":");
  function visit(file: string): void {
    const before = fs.lstatSync(file, { bigint: true });
    const stamp = version(before);
    hash.update(JSON.stringify([path.relative(root, file), stamp]) + "\n");
    if (before.isDirectory()) {
      for (const entry of fs.readdirSync(file).sort()) visit(path.join(file, entry));
    } else if (before.isFile()) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (version(fs.fstatSync(fd, { bigint: true })) !== stamp) throw new Error("file replaced: " + file);
        hash.update(digestFileDescriptor(fd));
      } finally {
        fs.closeSync(fd);
      }
    } else {
      throw new Error("select a regular file or directory for evidence: " + file);
    }
    if (version(fs.lstatSync(file, { bigint: true })) !== stamp) throw new Error("changed while reading: " + file);
  }
  visit(root);
  return hash.digest("hex");
}

export function ignoredInputs(repo: string, submodules: string[]): FileMap {
  const files: FileMap = Object.create(null);
  for (const dir of [repo, ...submodules]) {
    for (const rel of gitPaths(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) {
      const file = path.join(dir, rel);
      // Git can return a whole embedded ignored directory with a trailing slash.
      addInput(file, files, false);
    }
  }
  return files;
}

function addInput(file: string, files: FileMap, includeGit: boolean): void {
  if (Object.hasOwn(files, file)) return;
  const st = fs.lstatSync(file);
  if (!st.isDirectory()) {
    files[file] = fileDigest(file);
    return;
  }
  files[file] = "directory";
  for (const name of fs.readdirSync(file).sort()) {
    if (includeGit || name !== ".git") addInput(path.join(file, name), files, includeGit);
  }
}

export function digestInputs(inputs: FileMap, omit: string[] = []): string {
  const hash = crypto.createHash("sha256");
  for (const file of Object.keys(inputs).sort()) {
    if (!omit.some((dir) => containsPath(dir, file))) {
      hash.update(JSON.stringify([file, inputs[file]]) + "\n");
    }
  }
  return hash.digest("hex");
}

// Git's ordinary ignored-file list omits empty directories. A gate can still
// list their names from a readable parent, even when Seatbelt hides their contents.
export function candidateDirectories(repo: string): string[] {
  const dirs: string[] = [];
  function visit(parent: string) {
    for (const entry of fs.readdirSync(parent, {withFileTypes:true})) {
      if (!entry.isDirectory() || entry.name === ".git") continue;
      const dir = path.join(parent,entry.name);
      dirs.push(dir);
      visit(dir);
    }
  }
  visit(repo);
  return dirs;
}

export function gateViewHash(inputs: FileMap, dirs: string[], hidden: string[], admitted: string[]): string {
  const visible: FileMap = Object.create(null);
  const readable = (file: string) =>
    !hidden.some(root => containsPath(root, file)) || admitted.some(root => containsPath(root, file));
  for (const [file, value] of Object.entries(inputs)) {
    if (readable(file)) visible[file] = value;
  }
  for (const dir of dirs) {
    // Names at the boundary are visible to readdir(parent). Nested names
    // inside denied directories are not visible unless explicitly admitted.
    if (readable(path.dirname(dir)) || readable(dir)) visible[dir] = "directory";
  }
  return digestInputs(visible);
}

// These roots are explicitly supplied by the host. Resolve only links whose target
// is also covered by a declared root. System toolchains are part of the host.
export const macGateSystemRoots = [
  "/System/Library", "/Library/Apple", "/Library/Developer", "/Library/Java/JavaVirtualMachines",
  "/Applications/Xcode.app", "/usr", "/bin", "/sbin", "/opt/homebrew", "/nix/store", "/private/etc", "/dev",
];

export function declaredDigest(roots: string[], legacyLinks = false): string {
  const files: FileMap = Object.create(null);
  for (const root of roots) {
    const real = fs.realpathSync(root);
    if (!roots.includes(real)) {
      throw new Error("declared dependency now resolves to a different path: " + root);
    }
    addInput(real, files, true);
    if (real !== root) files[root] = "link:" + real;
  }
  for (const [file, signature] of Object.entries(files)) {
    if (!signature.startsWith("link:")) continue;
    let target: string;
    try {
      target = fs.realpathSync(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (!legacyLinks) files[file] = JSON.stringify([signature, null]);
      continue;
    }
    const trusted = process.platform === "darwin" && macGateSystemRoots.some(root => containsPath(root, target));
    if (!trusted && !roots.some(root => containsPath(root, target))) throw new Error("declare the resolved dependency for symlink " + file);
    // Include the final destination as well as the link text when a chain is retargeted.
    if (!legacyLinks) files[file] = JSON.stringify([signature, target]);
  }
  return digestInputs(files);
}
