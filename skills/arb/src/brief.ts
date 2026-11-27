import fs from "node:fs";
import path from "node:path";

export type ReviewVerdict = "ACCEPT" | "ACCEPT-WITH-FIXES" | "REJECT";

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
): void {
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  const ts = new Date().toISOString();
  const header = [
    "",
    `===== arb run ${ts} =====`,
    `[arb] attempt-id: ${meta.attemptId} task=${meta.taskId} role=${meta.role} engine=${meta.engine} model=${meta.model} effort=${meta.effort} mode=${meta.permissionMode}`,
    "",
  ].join("\n");
  fs.appendFileSync(resultPath, header, "utf8");
}

export function appendResultLine(resultPath: string, line: string): void {
  fs.appendFileSync(resultPath, `${line}\n`, "utf8");
}

export function parseReviewVerdict(replyText: string): ReviewVerdict {
  // Match explicit Verdict line from agents/reviewer/SKILL.md format first:
  // e.g. "- **Verdict**: `ACCEPT`" or "Verdict: REJECT" or "## Verdict\nACCEPT-WITH-FIXES"
  const explicit = replyText.match(
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*|#+\s*)?Verdict(?:\*\*)?\s*[:\-]?\s*`?(ACCEPT-WITH-FIXES|ACCEPT|REJECT)\b`?/i,
  );
  if (explicit && explicit[1]) {
    return explicit[1].toUpperCase() as ReviewVerdict;
  }

  // Fallback heuristics for legacy adversarial review replies
  if (/\bno blockers found\b/i.test(replyText) && !/\bblocker\s*:/i.test(replyText)) {
    return "ACCEPT";
  }
  if (/\bREJECT\b/.test(replyText) || /\bblocker\b/i.test(replyText)) {
    return "REJECT";
  }
  if (/\bACCEPT-WITH-FIXES\b/i.test(replyText)) {
    return "ACCEPT-WITH-FIXES";
  }
  if (/\bACCEPT\b/.test(replyText)) {
    return "ACCEPT";
  }
  return "REJECT";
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

export function buildReviewBrief(opts: {
  skillDir: string;
  implBriefPath: string;
  replyPath: string;
  scope: string;
  extraFilePath?: string;
  outPath: string;
  legLabel: string;
}): string {
  const implAbs = path.resolve(opts.implBriefPath);
  const replyAbs = path.resolve(opts.replyPath);
  const outAbs = path.resolve(opts.outPath);
  const briefsDir = path.dirname(outAbs);

  if (!fs.existsSync(implAbs) || fs.statSync(implAbs).size === 0) {
    throw new Error(`implementation brief missing or empty: ${implAbs}`);
  }
  if (!fs.existsSync(replyAbs) || fs.statSync(replyAbs).size === 0) {
    throw new Error(`implementer reply missing or empty: ${replyAbs}`);
  }

  const implText = fs.readFileSync(implAbs, "utf8");
  const replyText = fs.readFileSync(replyAbs, "utf8");
  const titleMatch = implText.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1]!.trim() : path.basename(implAbs);

  const reviewerSkillPath = path.resolve(opts.skillDir, "..", "..", "agents", "reviewer", "SKILL.md");
  let reviewerProtocol = "";
  if (fs.existsSync(reviewerSkillPath)) {
    const rawSkill = fs.readFileSync(reviewerSkillPath, "utf8");
    reviewerProtocol = rawSkill.replace(/^---[\s\S]*?---\s*/, "").trim();
  }

  const sections: string[] = [
    `# Adversarial Review [${opts.legLabel}] (read-only: do not modify any files)`,
    `Under review: ${title}`,
    `Diff / target scope: ${opts.scope}`,
    "",
    `This review brief and every brief it references live OUTSIDE the repo at absolute paths under \`${briefsDir}/\`; read them by absolute path -- the worktree contains none of them.`,
    "Read-only: do not modify any files in the worktree or briefs directory. If you compile or run isolated test probes, write temporary artifacts ONLY under `$TMPDIR`.",
    "",
    "Do your best to find concrete, realistic reasons to REJECT the current change.",
    "You MUST include an explicit `- **Verdict**: ACCEPT | ACCEPT-WITH-FIXES | REJECT` line in your final output.",
  ];

  if (reviewerProtocol) {
    sections.push("", "## Standing Reviewer Protocol (`agents/reviewer/SKILL.md`)", "", reviewerProtocol);
  }

  sections.push(
    "",
    "## Original Task Brief",
    `(\`${implAbs}\`)`,
    "",
    implText.trim(),
    "",
    "## Implementer's Conclusion (treat all 'verified' claims as unverified hypotheses)",
    `(\`${replyAbs}\`)`,
    "",
    replyText.trim(),
  );

  if (opts.extraFilePath) {
    const extraAbs = path.resolve(opts.extraFilePath);
    if (!fs.existsSync(extraAbs) || fs.statSync(extraAbs).size === 0) {
      throw new Error(`--extra-file missing or empty: ${extraAbs}`);
    }
    sections.push(
      "",
      "## Additional Blocker Criteria & Probes",
      `(\`${extraAbs}\`)`,
      "",
      fs.readFileSync(extraAbs, "utf8").trim(),
    );
  }

  fs.mkdirSync(briefsDir, { recursive: true });
  fs.writeFileSync(outAbs, `${sections.join("\n")}\n`, "utf8");
  return outAbs;
}
