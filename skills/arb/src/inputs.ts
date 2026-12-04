import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export type FileMap = Record<string, string>;
export type FileDelta = [path: string, before: string | null, after: string | null];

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

function fileDigest(file: string): string {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return "link:" + fs.readlinkSync(file);
  if (!st.isFile()) throw new Error("unsupported build input: " + file);
  const hash = crypto.createHash("sha256").update("file:" + (st.mode & 0o111) + "\0");
  const fd = fs.openSync(file, "r");
  try {
    for (let count; (count = fs.readSync(fd, readBuffer)) > 0;) hash.update(readBuffer.subarray(0, count));
  } finally {
    fs.closeSync(fd);
  }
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

// These roots are explicitly supplied by the host. Resolve only links whose target
// is also covered by a declared root. System toolchains are part of the host.
export function declaredDigest(roots: string[]): string {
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
    if (signature.startsWith("link:") && !roots.some((root) => containsPath(root, fs.realpathSync(file)))) {
      throw new Error("declare the resolved dependency for symlink " + file);
    }
  }
  return digestInputs(files);
}
