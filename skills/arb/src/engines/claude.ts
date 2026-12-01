import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { createEngineSandbox } from "../sandbox.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

export async function runClaudeEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const claudeBin = resolveExecutable("ARB_CLAUDE_BIN", "claude");
  const briefRaw = fs.readFileSync(ctx.briefPath, "utf8");

  // Name the session before launch so the sandbox can admit only its records.
  const sessionId = ctx.resumeSessionId ?? randomUUID();
  const sandbox = createEngineSandbox({ ...ctx, engine: "claude", claudeSessionId: sessionId });

  try {
    const preamble =
      ctx.permissionMode === "read-only"
        ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- write temporary compiler/test probe files ONLY under ${sandbox.roTmpDir}]\n\n`
        : `[Workspace: ${ctx.worktree}]\n\n`;

    const fullPrompt = `${preamble}${briefRaw}`;

    const rawCmd: string[] = [
      claudeBin,
      "-p",
      "--model",
      ctx.model,
      "--effort",
      ctx.effort,
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--add-dir",
      path.dirname(ctx.briefPath),
    ];

    if (ctx.permissionMode === "read-only") {
      // Disallow file-mutation tools in Claude Code while keeping Bash open for
      // in-memory compiler/test probes; ro-probe.sb enforces OS-level EPERM on
      // any Bash attempt to write inside the worktree or briefs directory.
      rawCmd.push("--disallowedTools", "Edit,Write,NotebookEdit");
    }

    if (ctx.resumeSessionId) {
      rawCmd.push("--resume", ctx.resumeSessionId);
    } else if (ctx.forkSessionId) {
      rawCmd.push("--resume", ctx.forkSessionId, "--fork-session", "--session-id", sessionId);
    } else {
      rawCmd.push("--session-id", sessionId);
    }

    // Clear CLAUDECODE and CLAUDE_CODE_SUBAGENT_MODEL so nested invocations never
    // inherit subagent model overrides or interactive nesting guards.
    const cleanEnv: Record<string, string | undefined> = { ...process.env };
    delete cleanEnv.CLAUDECODE;
    delete cleanEnv.CLAUDE_CODE_SUBAGENT_MODEL;

    const wrapped = sandbox.wrapCommand(rawCmd, cleanEnv);

    appendResultLine(
      ctx.resultPath,
      `[arb:claude] spawn ${wrapped.cmd[0]} (model=${ctx.model}, effort=${ctx.effort}, mode=${ctx.permissionMode})`,
    );

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(wrapped.cmd[0]!, wrapped.cmd.slice(1), {
        cwd: ctx.worktree,
        env: wrapped.env as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      if (child.pid) ctx.onSpawn?.(child.pid);
      child.stdin.write(fullPrompt + reviewSuffix(ctx.role));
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
      const jsonCandidate = stdoutText.startsWith("{")
        ? stdoutText
        : (stdoutText
            .split(/\r?\n/)
            .reverse()
            .find((ln) => ln.trim().startsWith("{")) ?? "");

      if (jsonCandidate) {
        try {
          const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
          if (typeof parsed.session_id === "string" && parsed.session_id) {
            engineSessionId = parsed.session_id;
          }
          if (typeof parsed.model === "string" && parsed.model) {
            observedModel = parsed.model;
          }
          if (!observedModel && parsed.modelUsage && typeof parsed.modelUsage === "object") {
            const usageMap = parsed.modelUsage as Record<string, Record<string, unknown>>;
            const keys = Object.keys(usageMap);
            if (keys.length === 1) {
              const primaryKey = keys[0]!;
              const canonical = usageMap[primaryKey]?.canonicalModel;
              observedModel = typeof canonical === "string" ? canonical : primaryKey;
            }
          }
          if (typeof parsed.result === "string") {
            replyText = parsed.result.trim();
          }
          if (parsed.is_error === true) {
            finalExit = finalExit || 1;
            errorMessage = replyText || "claude returned is_error=true";
          }
          if (engineSessionId) {
            ctx.onSession?.(engineSessionId, observedModel);
          }
        } catch {
          replyText = stdoutText;
        }
      } else {
        replyText = stdoutText;
      }
    }

    if (finalExit !== 0 && !errorMessage) {
      errorMessage =
        stderrChunks.join("").trim().slice(-600) || `claude exited with code ${finalExit}`;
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
  } finally {
    sandbox.cleanup();
  }
}
