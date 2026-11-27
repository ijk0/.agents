import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ensureArbDirs, getArbHome } from "./config.ts";
import { ArbDatabase } from "./db.ts";
import { getAgySessionsIndexPath, type AgySessionRef } from "./quota.ts";
import { computeProjectSlug, resolveWorktree } from "./tree.ts";

export interface HandoffBundle {
  handoffPath: string;
  conversationId: string | null;
  transcriptPath: string | null;
  promptText: string;
}

function findTranscriptFromBrainScan(worktreeReal: string): {
  conversationId: string;
  transcriptPath: string;
} | null {
  const brainDir =
    process.env.ARB_AGY_BRAIN_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  if (!fs.existsSync(brainDir)) return null;

  const candidates: { conversationId: string; transcriptPath: string; mtimeMs: number }[] = [];
  for (const name of fs.readdirSync(brainDir)) {
    const tp = path.join(brainDir, name, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(tp)) {
      const st = fs.statSync(tp);
      candidates.push({ conversationId: name, transcriptPath: tp, mtimeMs: st.mtimeMs });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // First prefer the newest transcript that references this worktree path
  for (const c of candidates.slice(0, 15)) {
    try {
      const raw = fs.readFileSync(c.transcriptPath, "utf8");
      if (raw.includes(worktreeReal)) {
        return { conversationId: c.conversationId, transcriptPath: c.transcriptPath };
      }
    } catch {
      // Ignore unreadable transcript
    }
  }

  // Fallback to most recently active transcript overall
  if (candidates.length > 0) {
    return {
      conversationId: candidates[0]!.conversationId,
      transcriptPath: candidates[0]!.transcriptPath,
    };
  }
  return null;
}

function cleanUserContent(raw: string): string {
  const reqMatch = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const body = reqMatch ? reqMatch[1]!.trim() : raw.trim();
  if (body.includes("<CONTEXT_SUMMARY>")) {
    return "[Compacted session summary present]";
  }
  return body.slice(0, 800);
}

function summarizeAgyTranscript(transcriptPath: string): {
  recentTurns: string[];
  lastError: string | null;
} {
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((ln) => ln.trim().startsWith("{"));
  const tailLines = lines.slice(-60);

  const turns: string[] = [];
  let lastError: string | null = null;

  for (const ln of tailLines) {
    try {
      const step = JSON.parse(ln) as Record<string, unknown>;
      const type = String(step.type || "");
      const content = typeof step.content === "string" ? step.content : "";

      if (type === "USER_INPUT" && step.source === "USER_EXPLICIT" && content) {
        const cleaned = cleanUserContent(content);
        if (cleaned && cleaned !== "[Compacted session summary present]") {
          turns.push(`- **User**: ${cleaned.replace(/\n+/g, " ")}`);
        }
      } else if (type === "PLANNER_RESPONSE") {
        const toolCalls = Array.isArray(step.tool_calls)
          ? (step.tool_calls as Record<string, unknown>[])
              .map((tc) => String(tc.name || "tool"))
              .join(", ")
          : "";
        const msg = content.trim().slice(0, 500).replace(/\n+/g, " ");
        if (msg || toolCalls) {
          turns.push(
            `- **Orchestrator**: ${msg || "(tool call)"}${toolCalls ? ` [tools: ${toolCalls}]` : ""}`,
          );
        }
      } else if (type === "ERROR_MESSAGE") {
        const err = String(step.error || content || "").trim();
        if (err) lastError = err.slice(0, 400);
      }
    } catch {
      // Skip malformed line
    }
  }

  return {
    recentTurns: turns.slice(-10),
    lastError,
  };
}

export function buildHandoffBundle(opts: {
  worktree: string;
  targetProfile: string;
  arbHome?: string;
}): HandoffBundle {
  const arbHome = opts.arbHome || getArbHome();
  const paths = ensureArbDirs(arbHome);
  const realWorktree = resolveWorktree(opts.worktree);
  const projectSlug = computeProjectSlug(realWorktree);

  // 1. Locate latest agy session for this worktree (index first, then brain scan)
  let conversationId: string | null = null;
  let transcriptPath: string | null = null;

  const indexPath = getAgySessionsIndexPath(arbHome);
  if (fs.existsSync(indexPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Record<string, AgySessionRef>;
      const hit = idx[realWorktree] || idx.__latest__;
      if (hit && hit.transcriptPath && fs.existsSync(hit.transcriptPath)) {
        conversationId = hit.conversationId;
        transcriptPath = hit.transcriptPath;
      }
    } catch {
      // Ignore corrupt index
    }
  }

  if (!transcriptPath) {
    const scanned = findTranscriptFromBrainScan(realWorktree);
    if (scanned) {
      conversationId = scanned.conversationId;
      transcriptPath = scanned.transcriptPath;
    }
  }

  // 2. Summarize recent turns from agy transcript
  let recentTurns: string[] = [];
  let lastError: string | null = null;
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    const summary = summarizeAgyTranscript(transcriptPath);
    recentTurns = summary.recentTurns;
    lastError = summary.lastError;
  }

  // 3. Collect arb SQLite task/attempt ledger & git status
  const db = new ArbDatabase(arbHome);
  const recentAttempts = db.listAttempts({ projectSlug, limit: 8 });
  db.close();

  const gitStatusRes = spawnSync("git", ["-C", realWorktree, "status", "-s"], {
    encoding: "utf8",
  });
  const gitStatus =
    gitStatusRes.status === 0 && gitStatusRes.stdout.trim()
      ? gitStatusRes.stdout.trim().slice(0, 1500)
      : "(clean working tree)";

  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const handoffDir = path.join(paths.briefsRoot, projectSlug);
  fs.mkdirSync(handoffDir, { recursive: true });
  const handoffPath = path.join(handoffDir, `${ts}-HANDOFF.md`);

  const mdLines: string[] = [
    `# Session Handoff -> ${opts.targetProfile}`,
    "",
    `- **Worktree**: \`${realWorktree}\``,
    `- **Previous Antigravity Conversation**: \`${conversationId ?? "unknown"}\``,
    ...(transcriptPath ? [`- **Source Transcript**: \`${transcriptPath}\``] : []),
    ...(lastError ? [`- **Interruption Reason**: \`${lastError}\``] : []),
    "",
    "## 1. Recent Conversation Context (before interruption)",
    ...(recentTurns.length > 0 ? recentTurns : ["- (No prior transcript turns found)"]),
    "",
    "## 2. Active `arb` Task & Attempt Ledger",
  ];

  if (recentAttempts.length === 0) {
    mdLines.push("- (No recorded attempts in `~/.arb/state.db` for this worktree yet)");
  } else {
    for (const a of recentAttempts) {
      mdLines.push(
        `- \`${a.attempt_id}\` task=\`${a.task_id}\` role=\`${a.role}\` model=\`${a.engine}:${a.requested_model}\` status=\`${a.status}\` verdict=\`${a.verdict ?? "-"}\` reply=\`${a.reply_path}\``,
      );
    }
  }

  mdLines.push(
    "",
    "## 3. Working Tree `git status -s`",
    "```text",
    gitStatus,
    "```",
    "",
    "## 4. Next Action",
    "Read any relevant `.reply.md` or brief files referenced above (never dump `.result.md`), confirm current state briefly, and continue the interrupted workflow using the `/arb` orchestration protocol.",
    "",
  );

  fs.writeFileSync(handoffPath, mdLines.join("\n"), "utf8");

  const promptText = `Continuing from an interrupted Antigravity session (quota handoff). Read the handoff summary at ${handoffPath} and resume the task from the exact breakpoint.`;

  return {
    handoffPath,
    conversationId,
    transcriptPath,
    promptText,
  };
}
