import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type ReviewVerdict = "ACCEPT" | "ACCEPT-WITH-FIXES" | "REJECT" | "INVALID_FORMAT";

export function hashFileSha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function canonicalBriefPath(filePath: string): string {
  const abs = path.resolve(filePath);
  return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
}

export function publishBrief(directory: string, name: string, contents: Buffer): string {
  if (name !== path.basename(name) || !name.endsWith(".md") || name === ".md") {
    throw new Error("--submit requires a Markdown filename in the project briefs directory");
  }
  if (!contents.toString("utf8").trim()) throw new Error("--submit requires a nonempty brief on stdin");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, name);
  const staging = path.join(directory, "." + crypto.randomUUID() + ".tmp");
  try {
    fs.writeFileSync(staging, contents, { flag: "wx", mode: 0o600 });
    try {
      // Publish all bytes at once; concurrent retries cannot overwrite a brief.
      fs.linkSync(staging, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(contents)) {
        throw new Error("DISPATCH_MISMATCH: use a fresh brief filename for changed content: " + file);
      }
    }
  } finally {
    fs.rmSync(staging, { force: true });
  }
  return file;
}

export const verdictInstruction = "End with exactly one plain line beginning ARB-VERDICT: followed by one of ACCEPT, ACCEPT-WITH-FIXES, or REJECT. Put explanations on separate lines.";

export function isAcceptanceReview(role: string): boolean {
  return ["cold_review", "cross_review", "cross_review_alt"].includes(role);
}

export function reviewSuffix(role: string): string {
  return isAcceptanceReview(role) ? "\n\n" + verdictInstruction : "";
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

export function parseReviewVerdict(reply: string, markerRequired = false): ReviewVerdict {
  const lines = reply.split(/\r?\n/);
  let fence = "";
  const markers: string[] = [];
  const legacy: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^(?: {4}|\t)/.test(lines[i]!)) continue;
    const line = lines[i]!.trim();
    const block = /^(`{3,}|~{3,})/.exec(line);
    if (block) {
      if (!fence) fence = block[1]!;
      else if (line.startsWith(fence) && /^(`+|~+)$/.test(line)) fence = "";
      continue;
    }
    if (fence) continue;
    if (/^ARB-VERDICT\b/i.test(line)) {
      markers.push(line);
      continue;
    }
    if (markerRequired) continue;
    const label = line.replace(/^(?:[-*+]\s+|#{1,6}\s+)/, "").replace(/\*\*|__/g, "");
    const field = /^Verdict(?:\s*:\s*(.*)|\s*)$/i.exec(label);
    if (!field) continue;
    let value = field[1] || "";
    if (!value) {
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim()) j++;
      value = lines[j] ?? "";
    }
    legacy.push(value.trim());
  }
  if (markers.length || markerRequired) {
    if (markers.length !== 1) return "INVALID_FORMAT";
    const match = /^ARB-VERDICT: (ACCEPT|ACCEPT-WITH-FIXES|REJECT)$/.exec(markers[0]!);
    return match ? match[1] as ReviewVerdict : "INVALID_FORMAT";
  }
  if (legacy.length !== 1) return "INVALID_FORMAT";
  const match = /^(\*\*|__|`|)(ACCEPT-WITH-FIXES|ACCEPT|REJECT)\1(?:\.|\s+\(no blockers\))?$/i.exec(legacy[0]!);
  return match ? match[2]!.toUpperCase() as ReviewVerdict : "INVALID_FORMAT";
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

export function contractAppendix(text: string): string {
  return "\n\n## Host-approved root contract\n\n" + text;
}

export function buildReviewBrief(opts: {
  skillDir: string;
  implBriefPath: string;
  rootBriefPath?: string;
  approvedRoot?: { path: string; text: string };
  protectedEvidence?: string;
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

  const reviewerSkillPath = ["../../agents/reviewer/SKILL.md", "../reviewer/SKILL.md"]
    .map(rel => path.resolve(opts.skillDir, rel)).find(file => fs.existsSync(file));
  if (!reviewerSkillPath) throw new Error("MISSING_REVIEWER_PROTOCOL: install the reviewer skill alongside arb");
  const reviewerProtocol = fs.readFileSync(reviewerSkillPath, "utf8").replace(/^---[\s\S]*?---\s*/, "").trim();
  if (!reviewerProtocol) throw new Error("MISSING_REVIEWER_PROTOCOL: reviewer skill is empty");

  const sections: string[] = [
    `# Adversarial Review [${opts.legLabel}] (read-only: do not modify any files)`,
    `Under review: ${title}`,
    `Diff / target scope: ${opts.scope}`,
    "",
    `This brief includes the host's frozen inputs. Their paths identify each source. Check implementer claims against the worktree and original requirements.`,
    "Read-only: do not modify any files in the worktree or briefs directory. If you compile or run isolated test probes, write temporary artifacts ONLY under `$TMPDIR`.",
    "",
    "Do your best to find concrete, realistic reasons to REJECT the current change.",
    verdictInstruction,
  ];

  if (reviewerProtocol) {
    sections.push("", "## Standing Reviewer Protocol (`agents/reviewer/SKILL.md`)", "", reviewerProtocol);
  }

  sections.push("", "## Original Task Brief");
  if (opts.approvedRoot) {
    const root = opts.approvedRoot;
    sections.push(`(${JSON.stringify(root.path)}, host-approved replacement)`, "", root.text);
    const appendix = contractAppendix(root.text);
    const delta = implText.endsWith(appendix) ? implText.slice(0, -appendix.length) : implText;
    if (delta.trim() !== root.text.trim()) sections.push("", "## Current Writer Brief", `(\`${implAbs}\`)`, "", delta.trim());
  } else {
    if (opts.rootBriefPath && opts.rootBriefPath !== implAbs) {
      sections.push(`(\`${opts.rootBriefPath}\`)`, "", fs.readFileSync(opts.rootBriefPath,"utf8").trim(), "", "## Current Fix Brief");
    }
    sections.push(`(\`${implAbs}\`)`, "", implText.trim());
  }
  sections.push(
    "",
    "## Implementer's Conclusion (treat all 'verified' claims as unverified hypotheses)",
    `(\`${replyAbs}\`)`,
    "",
    replyText.trim(),
  );

  if (opts.protectedEvidence) sections.push("", opts.protectedEvidence);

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
