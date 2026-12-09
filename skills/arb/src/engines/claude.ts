import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import {
  parseFinalObject,
  resolveExecutable,
  type EngineRunContext,
  type EngineRunResult,
} from "./types.ts";

export async function runClaudeEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const claudeBin = resolveExecutable("ARB_CLAUDE_BIN", "claude");
  const briefRaw = fs.readFileSync(ctx.briefPath, "utf8");
  const sessionId = ctx.resumeSessionId ?? randomUUID();

  const preamble =
    ctx.permissionMode === "read-only"
      ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- do not modify repository files; write temporary compiler/test probe files ONLY under $TMPDIR]\n\n`
      : `[Workspace: ${ctx.worktree}]\n\n`;
  const fullPrompt = `${preamble}${briefRaw}${reviewSuffix(ctx.role)}`;

  const args: string[] = [
    "-p",
    "--model",
    ctx.model,
    "--effort",
    ctx.effort,
    "--output-format",
    "stream-json",
    "--verbose",
    "--disable-slash-commands",
    "--dangerously-skip-permissions",
    "--add-dir",
    path.dirname(ctx.briefPath),
  ];

  if (ctx.permissionMode === "read-only") {
    args.push("--disallowedTools", "Edit,Write,NotebookEdit,Agent,Task");
  }

  if (ctx.resumeSessionId) {
    args.push("--resume", ctx.resumeSessionId);
  } else if (ctx.forkSessionId) {
    args.push("--resume", ctx.forkSessionId, "--fork-session", "--session-id", sessionId);
  } else {
    args.push("--session-id", sessionId);
  }

  const cleanEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ARB_ACTIVE_WORKER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  delete cleanEnv.CLAUDECODE;
  delete cleanEnv.CLAUDE_CODE_SUBAGENT_MODEL;

  appendResultLine(
    ctx.resultPath,
    `[arb:claude] spawn ${claudeBin} (model=${ctx.model}, effort=${ctx.effort}, mode=${ctx.permissionMode})`,
  );

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(claudeBin, args, {
      cwd: ctx.worktree,
      env: cleanEnv,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (child.pid) ctx.onSpawn?.(child.pid);
    child.stdin.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err);
    });
    child.stdin.write(fullPrompt);
    child.stdin.end();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk.toString("utf8"));
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const txt = chunk.toString("utf8");
      stderrChunks.push(txt);
      for (const ln of txt.split(/\r?\n/)) {
        if (ln.trim()) appendResultLine(ctx.resultPath, `[claude:stderr] ${ln}`);
      }
    });

    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

  const stdoutText = stdoutChunks.join("").trim();
  let engineSessionId: string | null = ctx.resumeSessionId ?? null;
  let observedModel: string | null = null;
  let replyText = "";
  let errorMessage: string | null = null;
  let finalExit = exitCode;

  if (stdoutText) {
    try {
      const parsed = parseFinalObject(
        stdoutText,
        (item) => item.type === "result",
        (item) => {
          const message = item.message as { role?: string; model?: string } | undefined;
          if (item.type === "assistant" && message?.role === "assistant" && typeof message.model === "string") {
            observedModel = message.model;
          }
        },
      );
      if (typeof parsed.session_id === "string" && parsed.session_id) {
        engineSessionId = parsed.session_id;
      }
      if (typeof parsed.model === "string" && parsed.model) {
        observedModel = parsed.model;
      }
      if (!observedModel && parsed.modelUsage && typeof parsed.modelUsage === "object") {
        const keys = Object.keys(parsed.modelUsage as Record<string, unknown>);
        if (keys.length > 0) observedModel = keys[0]!;
      }
      if (typeof parsed.result === "string") {
        replyText = parsed.result.trim();
      }
      if (parsed.type !== "result" || parsed.subtype !== "success" || parsed.is_error === true) {
        finalExit = finalExit || 1;
        errorMessage = replyText || "Claude returned an unsuccessful result";
      }
      if (engineSessionId) {
        ctx.onSession?.(engineSessionId, observedModel);
      }
    } catch {
      finalExit ||= 1;
      errorMessage = "invalid Claude final JSON";
    }
  }

  if (finalExit !== 0 && !errorMessage) {
    errorMessage = stderrChunks.join("").trim().slice(-600) || `claude exited with code ${finalExit}`;
  }

  appendResultLine(
    ctx.resultPath,
    `[arb:claude] done exit=${finalExit} session=${engineSessionId ?? "none"} observed=${observedModel ?? "unknown"}`,
  );

  return {
    exitCode: finalExit,
    replyText,
    engineSessionId,
    observedModel,
    errorMessage,
  };
}
