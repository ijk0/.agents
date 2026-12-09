import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

export async function runCodexEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const codexBin = resolveExecutable("ARB_CODEX_BIN", "codex");
  const sandboxMode = ctx.permissionMode === "workspace-write" ? "workspace-write" : "read-only";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ARB_ACTIVE_WORKER: "1",
    ARB_WORKSPACE: ctx.worktree,
  };

  const preamble =
    ctx.permissionMode === "read-only"
      ? `[Workspace: ${ctx.worktree}] [Mode: READ-ONLY -- do not modify repository files; write any temporary compiler/test probe files ONLY under $TMPDIR]\n\n`
      : `[Workspace: ${ctx.worktree}]\n\n`;
  const promptText = `${preamble}${fs.readFileSync(ctx.briefPath, "utf8")}${reviewSuffix(ctx.role)}`;

  const lastMsgFile = path.join(ctx.logsDir, `${ctx.attemptId}.codex-last.md`);
  try {
    fs.rmSync(lastMsgFile, { force: true });
  } catch {
    // Ignore missing file.
  }

  const commonFlags = [
    "--skip-git-repo-check",
    "-c",
    "features.plugins=false",
    "-m",
    ctx.model,
    "-c",
    `model_reasoning_effort="${ctx.effort}"`,
    "--json",
    "-o",
    lastMsgFile,
  ];

  let args: string[];
  if (ctx.resumeSessionId) {
    args = [
      "exec",
      "-C",
      ctx.worktree,
      "-s",
      sandboxMode,
      "resume",
      ...commonFlags,
      ctx.resumeSessionId,
      "-",
    ];
  } else if (ctx.forkSessionId) {
    args = [
      "exec",
      "-C",
      ctx.worktree,
      "-s",
      sandboxMode,
      "fork",
      ...commonFlags,
      ctx.forkSessionId,
      "-",
    ];
  } else {
    args = ["exec", "-C", ctx.worktree, "-s", sandboxMode, ...commonFlags, "-"];
  }

  appendResultLine(ctx.resultPath, `[arb:codex] spawn ${codexBin} ${args.join(" ")}`);

  let engineSessionId: string | null = ctx.resumeSessionId ?? null;
  let observedModel: string | null = null;
  let lastStreamReply = "";
  let turnCompleted = false;
  let sawJsonEvent = false;
  let turnFailure: string | null = null;
  const stderrChunks: string[] = [];

  const handleJsonLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith("{")) {
      appendResultLine(ctx.resultPath, trimmed);
      return;
    }
    try {
      const ev = JSON.parse(trimmed) as Record<string, unknown>;
      sawJsonEvent = true;
      const type = String(ev.type || "");
      if (type === "turn.started") {
        turnCompleted = false;
        lastStreamReply = "";
      }
      if (type === "turn.failed") {
        const failure = ev.error as { message?: string } | undefined;
        turnFailure = failure?.message || "Codex reported turn.failed";
      }
      if (type === "turn.completed") turnCompleted = true;

      if (typeof ev.thread_id === "string" && ev.thread_id) {
        engineSessionId = ev.thread_id;
        ctx.onSession?.(engineSessionId, observedModel);
      }
      if (typeof ev.model === "string" && ev.model) {
        observedModel = ev.model;
        if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
      }

      const payload =
        ev.payload && typeof ev.payload === "object"
          ? (ev.payload as Record<string, unknown>)
          : null;
      if (payload) {
        if (typeof payload.id === "string" && type === "session_meta") {
          engineSessionId = payload.id;
          ctx.onSession?.(engineSessionId, observedModel);
        }
        if (typeof payload.model === "string" && payload.model) {
          observedModel = payload.model;
          if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
        }
      }

      const item =
        ev.item && typeof ev.item === "object" ? (ev.item as Record<string, unknown>) : null;
      if (item) {
        const itemType = String(item.type || "");
        if (type === "item.completed" && itemType === "agent_message" && typeof item.text === "string") {
          lastStreamReply = item.text;
          appendResultLine(ctx.resultPath, `[codex:agent_message] (${item.text.length} chars)`);
          return;
        }
        if (itemType === "command_execution") {
          appendResultLine(
            ctx.resultPath,
            `[codex:cmd] ${String(item.command || "")} -> exit=${String(item.exit_code ?? "running")}`,
          );
          return;
        }
      }

      if (payload && payload.type === "message" && payload.role === "assistant") {
        const txt = extractTextFromContent(payload.content);
        if (txt) lastStreamReply = txt;
      }

      if (type === "error" || type === "turn.failed") {
        appendResultLine(ctx.resultPath, `[codex:${type}] ${trimmed}`);
      } else if (type) {
        appendResultLine(ctx.resultPath, `[codex:${type}]`);
      }
    } catch {
      appendResultLine(ctx.resultPath, trimmed);
    }
  };

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(codexBin, args, {
      cwd: ctx.worktree,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (child.pid) ctx.onSpawn?.(child.pid);
    child.stdin.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err);
    });
    child.stdin.write(promptText);
    child.stdin.end();

    let stdoutBuf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const ln of lines) handleJsonLine(ln);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const txt = chunk.toString("utf8");
      stderrChunks.push(txt);
      for (const ln of txt.split(/\r?\n/)) {
        if (ln.trim()) appendResultLine(ctx.resultPath, `[codex:stderr] ${ln}`);
      }
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
      resolve(code ?? 1);
    });
  });

  let replyText = "";
  if (fs.existsSync(lastMsgFile)) {
    replyText = fs.readFileSync(lastMsgFile, "utf8").trim();
    try {
      fs.rmSync(lastMsgFile, { force: true });
    } catch {
      // Ignore cleanup error.
    }
  }
  if (!replyText && lastStreamReply) {
    replyText = lastStreamReply.trim();
  }

  const errorMessage =
    turnFailure ||
    (exitCode !== 0
      ? stderrChunks.join("").trim().slice(-600) || `codex exited with code ${exitCode}`
      : sawJsonEvent && !turnCompleted && !replyText
        ? "Codex stream ended without turn.completed"
        : null);

  return {
    exitCode: exitCode || (errorMessage ? 1 : 0),
    replyText,
    engineSessionId,
    observedModel,
    errorMessage,
  };
}
