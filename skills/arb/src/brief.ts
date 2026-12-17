import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type ReviewVerdict = "ACCEPT" | "ACCEPT-WITH-FIXES" | "REJECT";

export const DEFAULT_MAX_REVIEW_ROUNDS = 2;

export function publishBrief(directory: string, name: string, contents: Buffer): string {
  if (name !== path.basename(name) || !name.endsWith(".md") || name === ".md") {
    throw new Error("--submit requires a Markdown filename in the project briefs directory");
  }
  if (!contents.toString("utf8").trim()) {
    throw new Error("--submit requires a nonempty brief on stdin");
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, name);
  const staging = path.join(directory, `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(staging, contents, { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(staging, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(contents)) {
        throw new Error(`DISPATCH_MISMATCH: use a fresh brief filename for changed content: ${file}`);
      }
    }
  } finally {
    fs.rmSync(staging, { force: true });
  }
  return file;
}

export const verdictInstruction =
  "End with one summary line: ARB-VERDICT: ACCEPT (or ACCEPT-WITH-FIXES or REJECT).";

export function isReviewRole(role: string): boolean {
  return ["cold_review", "cross_review", "cross_review_alt", "design_review"].includes(role);
}

export function reviewSuffix(role: string): string {
  return ["cold_review", "cross_review", "cross_review_alt"].includes(role)
    ? `\n\n${verdictInstruction}`
    : "";
}

export function deriveArtifactPaths(briefPath: string): {
  briefPath: string;
  resultPath: string;
  replyPath: string;
} {
  const abs = path.resolve(briefPath);
  const stem = abs.endsWith(".md") ? abs.slice(0, -3) : abs;
  return {
    briefPath: abs,
    resultPath: `${stem}.result.md`,
    replyPath: `${stem}.reply.md`,
  };
}

export function appendResultHeader(
  resultPath: string,
  meta: {
    attemptId: string;
    taskId: string;
    role: string;
    engine: string;
    model: string;
    effort: string;
    permissionMode: string;
  },
  append?: (file: string, text: string) => void,
): void {
  const ts = new Date().toISOString();
  const header = [
    "",
    `===== arb run ${ts} =====`,
    `[arb] attempt-id: ${meta.attemptId} task=${meta.taskId} role=${meta.role} engine=${meta.engine} model=${meta.model} effort=${meta.effort} mode=${meta.permissionMode}`,
    "",
  ].join("\n");
  if (append) append(resultPath, header);
  else {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.appendFileSync(resultPath, header, "utf8");
  }
}

export function appendResultLine(resultPath: string, line: string, append?: (file: string, text: string) => void): void {
  if (append) append(resultPath, line + "\n");
  else fs.appendFileSync(resultPath, line + "\n", "utf8");
}

/**
 * Advisory verdict extractor. Never fails an attempt on formatting quirks;
 * returns null when a free-form report omits an explicit verdict token.
 */
export function parseReviewVerdict(reply: string): ReviewVerdict | null {
  let fence = "";
  let found: ReviewVerdict | null = null;
  for (const rawLine of reply.split(/\r?\n/)) {
    const line = rawLine.trim();
    const block = /^(`{3,}|~{3,})/.exec(line);
    if (block) {
      if (!fence) fence = block[1]!;
      else if (line.startsWith(fence) && /^(`+|~+)$/.test(line)) fence = "";
      continue;
    }
    if (fence) continue;

    const clean = line
      .replace(/^(?:[-*+]\s+|#{1,6}\s+)/, "")
      .replace(/[*_`]/g, "")
      .trim();

    const marker = /^ARB-VERDICT\s*:\s*(ACCEPT-WITH-FIXES|ACCEPT|REJECT)\b/i.exec(clean);
    if (marker) {
      found = marker[1]!.toUpperCase() as ReviewVerdict;
      continue;
    }
    const legacy = /^Verdict\s*:\s*(ACCEPT-WITH-FIXES|ACCEPT|REJECT)\b/i.exec(clean);
    if (legacy && !found) {
      found = legacy[1]!.toUpperCase() as ReviewVerdict;
    }
  }
  if (found) return found;
  if (/\bno blockers found\b/i.test(reply) && !/\b(?:blocker|major)\b.*:/i.test(reply)) {
    return "ACCEPT";
  }
  return null;
}

export function nextReviewBriefPath(implBriefPath: string, suffixTag = "review"): string {
  const abs = path.resolve(implBriefPath);
  const stem = abs.endsWith(".md") ? abs.slice(0, -3) : abs;
  let candidate = `${stem}-${suffixTag}.md`;
  let round = 2;
  while (fs.existsSync(candidate)) {
    candidate = `${stem}-${suffixTag}-r${round}.md`;
    round += 1;
  }
  return candidate;
}

export interface PriorReviewContext {
  round: number;
  attemptId: string;
  replyPath: string;
  replyText: string;
  reviewedHead?: string | null;
  currentHead?: string | null;
  changedFilesSincePrior?: string[];
}

export function buildReviewBrief(opts: {
  skillDir: string;
  implBriefPath: string;
  replyPath?: string;
  scope: string;
  extraFilePath?: string;
  priorReview?: PriorReviewContext;
  testMutationSection?: string;
  outPath: string;
}): string {
  const implAbs = path.resolve(opts.implBriefPath);
  const outAbs = path.resolve(opts.outPath);
  const briefsDir = path.dirname(outAbs);

  if (!fs.existsSync(implAbs) || fs.statSync(implAbs).size === 0) {
    throw new Error(`implementation brief missing or empty: ${implAbs}`);
  }

  const implText = fs.readFileSync(implAbs, "utf8");
  const titleMatch = implText.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1]!.trim() : path.basename(implAbs);

  const replyAbs = opts.replyPath ? path.resolve(opts.replyPath) : undefined;
  const replyText =
    replyAbs && fs.existsSync(replyAbs) && fs.statSync(replyAbs).size > 0
      ? fs.readFileSync(replyAbs, "utf8").trim()
      : "";

  const reviewerSkillPath = ["../../agents/reviewer/SKILL.md", "../reviewer/SKILL.md"]
    .map((rel) => path.resolve(opts.skillDir, rel))
    .find((file) => fs.existsSync(file));
  const reviewerProtocol = reviewerSkillPath
    ? fs.readFileSync(reviewerSkillPath, "utf8").replace(/^---[\s\S]*?---\s*/, "").trim()
    : "";

  const sections: string[] = [
    "# Adversarial Cold-Read Review (read-only: do not modify any files)",
    `Under review: ${title}`,
    `Scope: ${opts.scope}`,
  ];

  if (opts.priorReview) {
    const pr = opts.priorReview;
    sections.push(
      `Follow-up round: Review Round #${pr.round + 1} (prior round #${pr.round}: \`${pr.attemptId}\`)`,
    );
    if (pr.reviewedHead && pr.currentHead && pr.reviewedHead !== pr.currentHead) {
      sections.push(
        `Fix delta since Round #${pr.round}: inspect \`git diff ${pr.reviewedHead} ${pr.currentHead}\` (plus any uncommitted working-tree edits via \`git diff ${pr.currentHead}\`).`,
      );
    }
    if (pr.changedFilesSincePrior && pr.changedFilesSincePrior.length > 0) {
      const shown = pr.changedFilesSincePrior.slice(0, 25).map((f) => `\`${f}\``).join(", ");
      const more =
        pr.changedFilesSincePrior.length > 25 ? ` (+${pr.changedFilesSincePrior.length - 25} more)` : "";
      sections.push(
        `Files changed since Round #${pr.round} (${pr.changedFilesSincePrior.length}): ${shown}${more}.`,
      );
    }
    sections.push(
      "",
      "This is a follow-up review. Focus on: (1) verifying whether every realistic blocker/major finding and reproduction from the prior review below is genuinely fixed, and (2) checking regressions introduced within the current fix scope. Do NOT re-audit unrelated unchanged areas or invent speculative new nits.",
    );
  } else {
    sections.push("", "Do your best to find concrete reasons to REJECT the current change.");
  }

  sections.push(
    "Output an issue list by severity (blocker / major / minor); if none, state explicitly \"no blockers found\".",
    "Only report TRUE issues reachable in realistic usage: before listing one, confirm the triggering input/state actually occurs in normal use. Do NOT report speculative extreme-edge-case findings, synthetic lock-pause/reflection micro-races, or over-defensive hardening nits.",
    "Verify with evidence against REAL project seams (standalone compiler or targeted test runs writing temporary files ONLY under `$TMPDIR`), never against stubs and never via shared build daemons (such as Gradle) that contend with host gates. Re-run every reproduction named in the brief. Confirm new tests and probes run under active production configuration rather than legacy or test-only defaults, honor repository-level `AGENTS.md` / `CLAUDE.md` invariants, and never pass by shrinking pre-existing test inputs, loosening assertions, or skipping failing tests. Expected outputs regenerated from the implementation under review are not evidence of correctness.",
    verdictInstruction,
    "",
    `This review brief and referenced \`*.md\` / \`*.reply.md\` artifacts live OUTSIDE the repo at absolute paths under \`${briefsDir}/\`; read those by absolute path. Do not read \`*.result.md\` execution logs by default (exclude \`-g '!*.result.md'\` when searching \`${briefsDir}/\`); use targeted \`rg\` on a specific \`*.result.md\` only when diagnosing execution failures.`,
  );

  if (reviewerProtocol) {
    sections.push("", "## Standing Reviewer Protocol (`agents/reviewer/SKILL.md`)", "", reviewerProtocol);
  }

  if (opts.priorReview && opts.priorReview.replyText.trim()) {
    const pr = opts.priorReview;
    const maxBytes = 32_768;
    const body =
      pr.replyText.length > maxBytes
        ? `${pr.replyText.slice(0, maxBytes)}\n\n...(truncated; read full prior report at \`${pr.replyPath}\`)`
        : pr.replyText.trim();
    sections.push(
      "",
      `## Prior Review Round #${pr.round} Findings & Reproductions (verify each open item)`,
      `(\`${pr.replyPath}\`)`,
      "",
      body,
    );
  }

  if (opts.testMutationSection && opts.testMutationSection.trim()) {
    sections.push("", opts.testMutationSection.trim());
  }

  sections.push("", "## Original Task / Fix Brief", `(\`${implAbs}\`)`, "", implText.trim());

  if (replyText && replyAbs) {
    sections.push(
      "",
      "## Implementer's Conclusion (treat 'verified' claims as hypotheses to check)",
      `(\`${replyAbs}\`)`,
      "",
      replyText,
    );
  }

  if (opts.extraFilePath) {
    const extraAbs = path.resolve(opts.extraFilePath);
    if (!fs.existsSync(extraAbs) || fs.statSync(extraAbs).size === 0) {
      throw new Error(`--extra-file missing or empty: ${extraAbs}`);
    }
    sections.push(
      "",
      "## Additional Checks (blocker criteria, reproductions to re-run)",
      `(\`${extraAbs}\`)`,
      "",
      fs.readFileSync(extraAbs, "utf8").trim(),
    );
  }

  fs.mkdirSync(briefsDir, { recursive: true });
  fs.writeFileSync(outAbs, `${sections.join("\n")}\n`, "utf8");
  return outAbs;
}
