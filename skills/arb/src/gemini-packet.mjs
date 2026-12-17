import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_PACKET_BYTES = 1024 * 1024;
export const MAX_MANIFEST_BYTES = 128 * 1024;
export const MAX_SUBMISSION_BYTES = 16 * 1024;
export const BOX_NAME = /^Arb-[0-9a-f]{12}$/;
export const JOB_NAME = /^Job-[0-9a-f]{12}$/;
export const GENERATION = /^[0-9a-f]{32}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
export const ATTEMPT_ID = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
export function requirePacket(condition, message) {
  if (!condition) throw new Error(message);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {RegExp} pattern @returns {value is string} */
export function matches(value, pattern) {
  // JS's $ also matches before a final newline.
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

/** @param {string | Buffer} value */
export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @param {string} filename */
export function statIfPresent(filename) {
  return fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
}

/** @param {{dev: bigint, ino: bigint}} stat */
export function inodeOf(stat) {
  return stat.dev + ":" + stat.ino;
}

/** @param {string} directory */
export function directoryInode(directory) {
  requirePacket(path.isAbsolute(directory) && path.resolve(directory) === directory, "Invalid directory path");
  const { root } = path.parse(directory);
  let current = root;
  let stat = fs.lstatSync(current, { bigint: true });
  for (const component of directory.slice(root.length).split("/").filter(Boolean)) {
    current = path.join(current, component);
    stat = fs.lstatSync(current, { bigint: true });
    requirePacket(stat.isDirectory() && !stat.isSymbolicLink(), "Expected a directory without symlinks");
  }
  return inodeOf(stat);
}

/** @param {string} filename @param {number} maxBytes */
export function readRegularFile(filename, maxBytes) {
  const parent = path.dirname(filename);
  const parentInode = directoryInode(parent);
  const stat = fs.lstatSync(filename, { bigint: true });
  requirePacket(stat.isFile() && stat.nlink === 1n && stat.size <= maxBytes, "Unsafe or oversized text file");
  requirePacket(fs.realpathSync.native(filename) === filename, "Noncanonical file path");
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    requirePacket(
      opened.isFile() && opened.nlink === 1n && opened.size <= maxBytes && inodeOf(opened) === inodeOf(stat),
      "File changed while opening",
    );
    const bytes = fs.readFileSync(fd);
    requirePacket(bytes.length <= maxBytes, "Unsafe or oversized text file");
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(filename, { bigint: true });
    requirePacket(
      directoryInode(parent) === parentInode && after.nlink === 1n && current.nlink === 1n &&
      inodeOf(current) === inodeOf(opened) && after.size === BigInt(bytes.length) && opened.mtimeNs === after.mtimeNs,
      "File or parent changed while reading",
    );
    return { bytes, inode: inodeOf(opened) };
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} filename @param {number} maxBytes */
export function readTextFile(filename, maxBytes) {
  const file = readRegularFile(filename, maxBytes);
  requirePacket(isUtf8(file.bytes) && !file.bytes.includes(0), "Invalid or oversized UTF-8 text");
  return file;
}

/** @param {string} filename @param {number} maxBytes @returns {unknown} */
export function readJsonFile(filename, maxBytes) {
  return JSON.parse(readTextFile(filename, maxBytes).bytes.toString("utf8"));
}

/** @param {unknown} value @returns {value is string} */
function isScopePath(value) {
  return typeof value === "string" && value.isWellFormed() && !/[\\:\p{Cc}]/u.test(value) &&
    value.split("/").every((segment) => !["", ".", "..", ".git", ".ds_store"].includes(segment.toLowerCase()));
}

/** @param {string} relPath */
export function isSensitivePath(relPath) {
  return relPath.split("/").some((segment) =>
    /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.dockercfg|\.ssh|\.gnupg|\.aws|id_(?:rsa|ed25519|ecdsa|dsa).*|authorized_keys|(?:credentials|secrets|token|service-account)\..*|.*\.(?:pem|p12|pfx|key|kdbx|jks|keystore|asc))$/i.test(segment),
  );
}

/** @param {unknown} targets @param {unknown} context */
export function scopePaths(targets, context) {
  requirePacket(
    Array.isArray(targets) && Array.isArray(context) && targets.length >= 1 && targets.length + context.length <= 32,
    "Expected 1 to 32 selected files including at least one target",
  );
  const seen = new Set();
  for (const file of [...targets, ...context]) {
    requirePacket(isScopePath(file) && !isSensitivePath(file), "Invalid or sensitive selected path");
    const normalized = file.normalize("NFC").toLowerCase();
    requirePacket(!seen.has(normalized), "Duplicate selected path");
    seen.add(normalized);
  }
  return { targets: /** @type {string[]} */ (targets), context: /** @type {string[]} */ (context) };
}

/** @typedef {{path: string, bytes: number, sha256: string}} PacketFile */
/** @typedef {{protocolVersion: 1, mode: "review", role: "cross_review", job: string, attemptId: string, generation: string, inputDigest: string, targets: string[], context: string[], files: PacketFile[]}} Manifest */

/** @param {PacketFile[]} files */
export function inputDigest(files) {
  return sha256(JSON.stringify(files.map((file) => [file.path, file.bytes, file.sha256]).sort()));
}

/** @param {string} root @param {string} job @param {string} [expectedInode] */
export function readManifest(root, job, expectedInode) {
  requirePacket(matches(job, JOB_NAME) && path.basename(root) === job, "Invalid job name");
  const inode = directoryInode(root);
  requirePacket(!expectedInode || inode === expectedInode, "Job directory changed");
  const raw = readTextFile(path.join(root, "manifest.json"), MAX_MANIFEST_BYTES).bytes;
  const value = /** @type {unknown} */ (JSON.parse(raw.toString("utf8")));
  requirePacket(
    isObject(value) && value.protocolVersion === 1 && value.mode === "review" && value.role === "cross_review" &&
    value.job === job && matches(value.attemptId, ATTEMPT_ID) && matches(value.generation, GENERATION) &&
    matches(value.inputDigest, SHA256) && Array.isArray(value.files),
    "Invalid review manifest",
  );
  const { targets, context } = scopePaths(value.targets, value.context);
  const required = new Set(["TASK.md", "changes.diff", ...[...targets, ...context].map((file) => "read/" + file)]);
  const allowed = new Set([...required, "test-mutations.md"]);
  const seen = new Set();
  let total = raw.length;
  const files = value.files.map((file) => {
    requirePacket(
      isObject(file) && typeof file.path === "string" && allowed.has(file.path) && !seen.has(file.path) &&
      typeof file.bytes === "number" && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && matches(file.sha256, SHA256),
      "Invalid manifest file entry",
    );
    seen.add(file.path);
    total += file.bytes;
    requirePacket(total <= MAX_PACKET_BYTES, "Packet exceeds 1 MiB");
    return { path: file.path, bytes: file.bytes, sha256: file.sha256 };
  });
  requirePacket(
    [...required].every((file) => seen.has(file)) && value.inputDigest === inputDigest(files),
    "Incomplete or inconsistent manifest",
  );
  /** @type {Manifest} */
  const manifest = {
    protocolVersion: 1, mode: "review", role: "cross_review", job,
    attemptId: value.attemptId, generation: value.generation, inputDigest: value.inputDigest, targets, context, files,
  };
  return { manifest, raw, inode };
}

/** @param {string} root @param {ReturnType<typeof readManifest>} packet */
export function readInputs(root, packet) {
  const inputs = new Map();
  for (const file of packet.manifest.files) {
    const { bytes } = readTextFile(path.join(root, file.path), MAX_PACKET_BYTES);
    requirePacket(bytes.length === file.bytes && sha256(bytes) === file.sha256, "Packet input changed: " + file.path);
    inputs.set(file.path, bytes);
  }
  requirePacket(directoryInode(root) === packet.inode, "Job directory changed");
  return /** @type {Map<string, Buffer>} */ (inputs);
}

const receiptWords = new Set([
  "receipt", "done", "ok", "okay", "submitted", "completed", "ack", "acknowledged",
  "received", "yes", "ready", "finished", "已提交", "已完成", "收到", "完成", "好的",
]);

/** @param {string} body */
export function hasReviewBody(body) {
  const wrapping = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;
  return body.split(/\r?\n/).some((raw) => {
    const line = raw.trim()
      .replace(/^(?:(?:[-*+>]|#{1,6}|\d+[.)])\s+)*(?:\[[ xX✓✔✗✘-]\]\s+)?/u, "")
      .replace(/^(?:\x60{3,}|~{3,})\s*[\w-]*$/, "");
    const unwrapped = line.replace(/[*_\x60\p{Ps}\p{Pe}\p{Cf}\p{Mn}]/gu, "").replace(wrapping, "");
    if (/^(?:ARB-VERDICT|Verdict)(?:\s*[:：]|$)/i.test(unwrapped)) return false;
    return line.replace(/\barbready-[0-9a-f]+\b/gi, " ")
      .toLowerCase()
      .split(/[\p{P}\p{S}\p{Cf}\p{Mn}\s]+/u)
      .some((token) => token.length > 0 && !receiptWords.has(token));
  });
}

export const REVIEW_INSTRUCTIONS =
  "Report findings with file:line, triggering input or condition, consequence, and a minimal fix. " +
  "State coverage gaps and any checks you could not perform.";
