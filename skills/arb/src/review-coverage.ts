import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { Database } from "bun:sqlite";
import {
  auditTestMutations,
  captureCandidateSnapshot,
  countSubstantiveTestLines,
  diffCandidateSnapshots,
  isTestOrFixturePath,
  repoHasCommit,
  type CandidateSnapshot,
  type TestMutationFinding,
} from "./tree.ts";

export interface JunitCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

const MAX_SNAPSHOT_JSON_BYTES = 65_536;

export function serializeCandidateSnapshot(snapshot: CandidateSnapshot | null | undefined): string | null {
  if (!snapshot) return null;
  const payload = JSON.stringify({
    head: snapshot.head,
    headTree: snapshot.headTree,
    dirty: snapshot.dirty,
    ...(snapshot.dirtyTestLines && Object.keys(snapshot.dirtyTestLines).length > 0
      ? { dirtyTestLines: snapshot.dirtyTestLines }
      : {}),
  });
  return Buffer.byteLength(payload, "utf8") <= MAX_SNAPSHOT_JSON_BYTES ? payload : null;
}

export function parseCandidateSnapshot(
  rawJson: string | null | undefined,
  fingerprint: string | null | undefined,
): Pick<CandidateSnapshot, "head" | "headTree" | "dirty" | "dirtyTestLines" | "fingerprint"> | null {
  if (!rawJson || !fingerprint) return null;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (
      typeof parsed.head !== "string" ||
      typeof parsed.headTree !== "string" ||
      !parsed.dirty ||
      typeof parsed.dirty !== "object" ||
      Array.isArray(parsed.dirty)
    ) {
      return null;
    }
    const dirty: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.dirty as Record<string, unknown>)) {
      if (typeof v === "string") dirty[k] = v;
    }
    let dirtyTestLines: Record<string, number> | undefined;
    if (
      parsed.dirtyTestLines &&
      typeof parsed.dirtyTestLines === "object" &&
      !Array.isArray(parsed.dirtyTestLines)
    ) {
      dirtyTestLines = {};
      for (const [k, v] of Object.entries(parsed.dirtyTestLines as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
          dirtyTestLines[k] = v;
        }
      }
    }
    return {
      head: parsed.head,
      headTree: parsed.headTree,
      dirty,
      dirtyTestLines,
      fingerprint,
    };
  } catch {
    return null;
  }
}

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|quot|apos|lt|gt|amp);/g, (full, ent: string) => {
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "amp") return "&";
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (ent.startsWith("#")) {
      const cp = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

function parseXmlElements(xml: string): XmlNode[] {
  const roots: XmlNode[] = [];
  const stack: XmlNode[] = [];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    i = lt;

    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", i)) {
      const end = xml.indexOf("]]>", i + 9);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<?", i)) {
      const end = xml.indexOf("?>", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!", i)) {
      let j = i + 2;
      let quote = "";
      let bracketDepth = 0;
      while (j < len) {
        const ch = xml[j]!;
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]" && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === ">" && bracketDepth === 0) {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }

    // Closing tag `</name>`
    if (xml[i + 1] === "/") {
      const gt = xml.indexOf(">", i + 2);
      if (gt < 0) break;
      const closeName = xml.slice(i + 2, gt).trim().toLowerCase();
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]!.tag === closeName) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag `<name attr="val" ...>`
    let j = i + 1;
    while (j < len && /\s/.test(xml[j]!)) j += 1;
    const nameStart = j;
    while (j < len && !/[\s/>=]/.test(xml[j]!)) j += 1;
    const tagName = xml.slice(nameStart, j).toLowerCase();
    if (!tagName) {
      i += 1;
      continue;
    }

    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (j < len) {
      while (j < len && /\s/.test(xml[j]!)) j += 1;
      if (j >= len) break;
      if (xml[j] === ">") {
        j += 1;
        break;
      }
      if (xml[j] === "/" && xml[j + 1] === ">") {
        selfClosing = true;
        j += 2;
        break;
      }

      const attrStart = j;
      while (j < len && !/[\s=/>]/.test(xml[j]!)) j += 1;
      const attrName = xml.slice(attrStart, j).toLowerCase();
      while (j < len && /\s/.test(xml[j]!)) j += 1;
      let attrVal = "";
      if (xml[j] === "=") {
        j += 1;
        while (j < len && /\s/.test(xml[j]!)) j += 1;
        const q = xml[j];
        if (q === '"' || q === "'") {
          j += 1;
          const valStart = j;
          while (j < len && xml[j] !== q) j += 1;
          attrVal = decodeXmlEntities(xml.slice(valStart, j));
          if (j < len) j += 1;
        } else {
          const valStart = j;
          while (j < len && !/[\s/>]/.test(xml[j]!)) j += 1;
          attrVal = decodeXmlEntities(xml.slice(valStart, j));
        }
      }
      if (attrName) attrs[attrName] = attrVal;
    }

    const node: XmlNode = { tag: tagName, attrs, children: [] };
    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else {
      roots.push(node);
    }
    if (!selfClosing) {
      stack.push(node);
    }
    i = j;
  }

  return roots;
}

function parseNonNegInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function evaluateTestCaseNode(node: XmlNode): JunitCounts {
  const hasFailure = node.children.some((c) => c.tag === "failure" || c.tag === "error");
  if (hasFailure) {
    return { total: 1, passed: 0, failed: 1, skipped: 0 };
  }
  const hasSkippedChild = node.children.some((c) => c.tag === "skipped");
  const statusAttr = (node.attrs.status ?? "").toLowerCase();
  const skippedAttr = (node.attrs.skipped ?? "").toLowerCase();
  if (hasSkippedChild || statusAttr === "skipped" || statusAttr === "disabled" || skippedAttr === "true" || skippedAttr === "1") {
    return { total: 1, passed: 0, failed: 0, skipped: 1 };
  }
  return { total: 1, passed: 1, failed: 0, skipped: 0 };
}

function evaluateSuiteContainer(node: XmlNode): JunitCounts {
  const childrenSum: JunitCounts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for (const child of node.children) {
    let sub: JunitCounts | null = null;
    if (child.tag === "testcase") {
      sub = evaluateTestCaseNode(child);
    } else if (child.tag === "testsuite" || child.tag === "testsuites") {
      sub = evaluateSuiteContainer(child);
    }
    if (sub) {
      childrenSum.total += sub.total;
      childrenSum.passed += sub.passed;
      childrenSum.failed += sub.failed;
      childrenSum.skipped += sub.skipped;
    }
  }

  const attrTests = parseNonNegInt(node.attrs.tests);
  const attrFailures =
    (parseNonNegInt(node.attrs.failures) ?? 0) + (parseNonNegInt(node.attrs.errors) ?? 0);
  const attrSkipped =
    (parseNonNegInt(node.attrs.skipped) ?? 0) +
    (parseNonNegInt(node.attrs.disabled) ?? 0) +
    (parseNonNegInt(node.attrs.cancelled) ?? 0);

  if (attrTests === null) {
    return childrenSum;
  }

  const total = Math.max(attrTests, childrenSum.total);
  const failed = Math.max(attrFailures, childrenSum.failed);
  const skipped = Math.max(attrSkipped, childrenSum.skipped);
  const passed = Math.max(0, total - failed - skipped);
  return { total, passed, failed, skipped };
}

export function parseJunitXmlContent(xml: string): JunitCounts {
  const roots = parseXmlElements(xml);
  const sum: JunitCounts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for (const root of roots) {
    if (root.tag === "testsuite" || root.tag === "testsuites") {
      const c = evaluateSuiteContainer(root);
      sum.total += c.total;
      sum.passed += c.passed;
      sum.failed += c.failed;
      sum.skipped += c.skipped;
    } else if (root.tag === "testcase") {
      const c = evaluateTestCaseNode(root);
      sum.total += c.total;
      sum.passed += c.passed;
      sum.failed += c.failed;
      sum.skipped += c.skipped;
    }
  }
  return sum;
}

export function aggregateJunitFiles(files: string[]): JunitCounts {
  const sum: JunitCounts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for (const file of files) {
    let xml: string;
    try {
      xml = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const counts = parseJunitXmlContent(xml);
    sum.total += counts.total;
    sum.passed += counts.passed;
    sum.failed += counts.failed;
    sum.skipped += counts.skipped;
  }
  return sum;
}

function readSubstantiveTestLineCountAtSnapshot(
  worktree: string,
  snap: Pick<CandidateSnapshot, "head" | "dirty" | "dirtyTestLines">,
  relPath: string,
  allowLiveWorktreeRead: boolean,
): number | null {
  if (snap.dirty[relPath] === "deleted") return 0;
  if (snap.dirtyTestLines && relPath in snap.dirtyTestLines) {
    return snap.dirtyTestLines[relPath]!;
  }
  if (relPath in snap.dirty) {
    if (allowLiveWorktreeRead) {
      const full = path.join(worktree, relPath);
      if (!fs.existsSync(full)) return 0;
      try {
        return countSubstantiveTestLines(fs.readFileSync(full, "utf8"));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!snap.head || !repoHasCommit(worktree, snap.head)) return null;
  const cat = spawnSync(
    "git",
    ["--no-optional-locks", "-C", worktree, "cat-file", "-e", `${snap.head}:${relPath}`],
    { encoding: "utf8" },
  );
  if (cat.status !== 0) return 0;
  const show = spawnSync(
    "git",
    ["--no-optional-locks", "-C", worktree, "show", `${snap.head}:${relPath}`],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (show.status !== 0) return null;
  return countSubstantiveTestLines(show.stdout);
}

function hasAddedSubstantiveTestEvidence(
  worktree: string,
  reviewSnap: Pick<CandidateSnapshot, "head" | "dirty" | "dirtyTestLines"> | null,
  targetSnap: Pick<CandidateSnapshot, "head" | "dirty" | "dirtyTestLines"> | null,
  unreviewedTestFiles: string[],
): boolean {
  if (unreviewedTestFiles.length === 0) return false;
  if (!reviewSnap || !targetSnap || !fs.existsSync(worktree)) return false;

  for (const relPath of unreviewedTestFiles) {
    const afterCount = readSubstantiveTestLineCountAtSnapshot(worktree, targetSnap, relPath, true);
    if (afterCount === null || afterCount <= 0) continue;
    const beforeCount = readSubstantiveTestLineCountAtSnapshot(worktree, reviewSnap, relPath, false);
    if (beforeCount === null) {
      // Legacy review snapshot lacked dirtyTestLines on an already-dirty test file; require non-deleted existing file.
      if (targetSnap.dirty[relPath] !== "deleted") return true;
      continue;
    }
    if (afterCount > beforeCount) {
      return true;
    }
  }
  return false;
}

export interface ReviewCoverageSummary {
  taskId: string;
  projectSlug: string;
  baseRev: string | null;
  candidateHash: string | null;
  completedReviewRounds: number;
  latestReview: {
    attemptId: string;
    round: number;
    verdict: string | null;
    head: string | null;
    candidateHash: string | null;
  } | null;
  latestGate: {
    gateId: string;
    status: string;
    head: string;
    candidateHash: string | null;
    freshReports: number;
    tests: JunitCounts | null;
  } | null;
  status: "no_review" | "matched" | "unreviewed_delta" | "unverified";
  unreviewedFiles: string[];
  unreviewedProductionFiles: string[];
  unreviewedTestFiles: string[];
  unresolvedReject: boolean;
  postRejectUntestedFix: boolean;
  baselineTestMutations: Pick<TestMutationFinding, "path" | "kind" | "removedLines" | "addedSkipMarkers">[];
}

export function computeTaskReviewCoverage(opts: {
  sqlite: Database;
  worktree: string;
  projectSlug: string;
  taskId: string;
  explicitBase?: string | null;
  targetSnapshot?: CandidateSnapshot | null;
}): ReviewCoverageSummary {
  const tables = new Set(
    (opts.sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (t) => t.name,
    ),
  );
  const attemptCols = tables.has("attempts")
    ? new Set(
        (opts.sqlite.query("PRAGMA table_info(attempts)").all() as { name: string }[]).map((c) => c.name),
      )
    : new Set<string>();
  const gateCols = tables.has("gates")
    ? new Set((opts.sqlite.query("PRAGMA table_info(gates)").all() as { name: string }[]).map((c) => c.name))
    : new Set<string>();

  const hasAttemptCandidate = attemptCols.has("candidate_hash") && attemptCols.has("candidate_snapshot");
  const hasAttemptVerdict = attemptCols.has("verdict");
  const hasAttemptStartTree = attemptCols.has("start_tree_hash");
  const firstStartRow =
    tables.has("attempts") && hasAttemptStartTree
      ? (opts.sqlite
          .query(
            "SELECT start_tree_hash FROM attempts WHERE project_slug = ? AND task_id = ? " +
              "AND start_tree_hash IS NOT NULL AND start_tree_hash != '' " +
              (attemptCols.has("role") ? "AND role NOT IN ('cross_review', 'cross_review_alt') " : "") +
              "ORDER BY rowid ASC LIMIT 1",
          )
          .get(opts.projectSlug, opts.taskId) as { start_tree_hash: string } | null)
      : null;

  const reviews =
    tables.has("attempts") && attemptCols.has("role") && attemptCols.has("status")
      ? (opts.sqlite
          .query(
            `SELECT attempt_id, ${hasAttemptVerdict ? "verdict" : "NULL AS verdict"},
                    ${hasAttemptStartTree ? "start_tree_hash" : "NULL AS start_tree_hash"},
                    ${hasAttemptCandidate ? "candidate_hash, candidate_snapshot" : "NULL AS candidate_hash, NULL AS candidate_snapshot"}
             FROM attempts
             WHERE project_slug = ? AND task_id = ? AND role = 'cold_review' AND status = 'completed'
             ORDER BY rowid ASC`,
          )
          .all(opts.projectSlug, opts.taskId) as {
          attempt_id: string;
          verdict: string | null;
          start_tree_hash: string | null;
          candidate_hash: string | null;
          candidate_snapshot: string | null;
        }[])
      : [];

  const hasGateCandidate = gateCols.has("candidate_hash");
  const hasGateFreshReports = gateCols.has("fresh_reports");
  const hasGateJunit =
    gateCols.has("tests_total") &&
    gateCols.has("tests_passed") &&
    gateCols.has("tests_failed") &&
    gateCols.has("tests_skipped");

  const latestGateRow =
    tables.has("gates") && gateCols.size > 0
      ? (opts.sqlite
          .query(
            `SELECT gate_id, status, tree_hash,
                    ${hasGateFreshReports ? "fresh_reports" : "0 AS fresh_reports"},
                    ${hasGateCandidate ? "candidate_hash" : "NULL AS candidate_hash"},
                    ${hasGateJunit ? "tests_total, tests_passed, tests_failed, tests_skipped" : "NULL AS tests_total, NULL AS tests_passed, NULL AS tests_failed, NULL AS tests_skipped"}
             FROM gates
             WHERE project_slug = ? AND task_id = ? AND status != 'running'
             ORDER BY rowid DESC LIMIT 1`,
          )
          .get(opts.projectSlug, opts.taskId) as {
          gate_id: string;
          status: string;
          tree_hash: string;
          fresh_reports: number;
          candidate_hash: string | null;
          tests_total: number | null;
          tests_passed: number | null;
          tests_failed: number | null;
          tests_skipped: number | null;
        } | null)
      : null;

  const targetSnap =
    opts.targetSnapshot !== undefined
      ? opts.targetSnapshot
      : fs.existsSync(opts.worktree)
        ? captureCandidateSnapshot(opts.worktree)
        : null;

  const audit = fs.existsSync(opts.worktree)
    ? auditTestMutations(opts.worktree, opts.explicitBase ?? firstStartRow?.start_tree_hash ?? null)
    : { baseRev: opts.explicitBase ?? firstStartRow?.start_tree_hash ?? null, mutations: [] };

  const completedReviewRounds = reviews.length;
  const lastReview = reviews.at(-1) ?? null;
  const reviewSnap = lastReview
    ? parseCandidateSnapshot(lastReview.candidate_snapshot, lastReview.candidate_hash)
    : null;

  let status: ReviewCoverageSummary["status"] = "no_review";
  let unreviewedFiles: string[] = [];

  if (lastReview) {
    if (reviewSnap && targetSnap && fs.existsSync(opts.worktree)) {
      const diffRes = diffCandidateSnapshots(opts.worktree, reviewSnap, targetSnap);
      if (!diffRes.ok) {
        status = "unverified";
      } else {
        unreviewedFiles = diffRes.changedFiles;
        status = unreviewedFiles.length === 0 ? "matched" : "unreviewed_delta";
      }
    } else if (
      lastReview.candidate_hash &&
      targetSnap?.fingerprint &&
      lastReview.candidate_hash === targetSnap.fingerprint &&
      (!lastReview.start_tree_hash ||
        (fs.existsSync(opts.worktree) && repoHasCommit(opts.worktree, lastReview.start_tree_hash)))
    ) {
      status = "matched";
    } else if (
      lastReview.start_tree_hash &&
      fs.existsSync(opts.worktree) &&
      repoHasCommit(opts.worktree, lastReview.start_tree_hash)
    ) {
      const diff = spawnSync(
        "git",
        ["--no-optional-locks", "-C", opts.worktree, "diff", "--name-only", "-z", lastReview.start_tree_hash],
        { encoding: "utf8" },
      );
      const names =
        diff.status === 0 && diff.stdout ? diff.stdout.split("\0").filter(Boolean).sort() : [];
      if (diff.status === 0 && names.length > 0 && lastReview.start_tree_hash !== targetSnap?.head) {
        unreviewedFiles = names;
        status = "unreviewed_delta";
      } else {
        status = "unverified";
      }
    } else {
      status = "unverified";
    }
  }

  const unreviewedTestFiles = unreviewedFiles.filter((p) => isTestOrFixturePath(p));
  const unreviewedProductionFiles = unreviewedFiles.filter((p) => !isTestOrFixturePath(p));
  const unresolvedReject = lastReview?.verdict === "REJECT" && status === "matched";
  const hasValidTestAddition = hasAddedSubstantiveTestEvidence(
    opts.worktree,
    reviewSnap,
    targetSnap,
    unreviewedTestFiles,
  );
  const postRejectUntestedFix =
    lastReview?.verdict === "REJECT" &&
    status === "unreviewed_delta" &&
    unreviewedProductionFiles.length > 0 &&
    !hasValidTestAddition;

  return {
    taskId: opts.taskId,
    projectSlug: opts.projectSlug,
    baseRev: audit.baseRev,
    candidateHash: targetSnap?.fingerprint ?? null,
    completedReviewRounds,
    latestReview: lastReview
      ? {
          attemptId: lastReview.attempt_id,
          round: completedReviewRounds,
          verdict: lastReview.verdict,
          head: lastReview.start_tree_hash,
          candidateHash: lastReview.candidate_hash,
        }
      : null,
    latestGate: latestGateRow
      ? {
          gateId: latestGateRow.gate_id,
          status: latestGateRow.status,
          head: latestGateRow.tree_hash,
          candidateHash: latestGateRow.candidate_hash,
          freshReports: latestGateRow.fresh_reports,
          tests:
            latestGateRow.tests_total !== null
              ? {
                  total: latestGateRow.tests_total,
                  passed: latestGateRow.tests_passed ?? 0,
                  failed: latestGateRow.tests_failed ?? 0,
                  skipped: latestGateRow.tests_skipped ?? 0,
                }
              : null,
        }
      : null,
    status,
    unreviewedFiles,
    unreviewedProductionFiles,
    unreviewedTestFiles,
    unresolvedReject,
    postRejectUntestedFix,
    baselineTestMutations: audit.mutations.map((m) => ({
      path: m.path,
      kind: m.kind,
      removedLines: m.removedLines,
      addedSkipMarkers: m.addedSkipMarkers,
    })),
  };
}
